/**
 * PODA P04.3-A.3 — Revised Structural Corpus, Unseen Variants & Next Exploratory Pi v2 Pilot Preparation
 *
 * Strictly preserves historical P04.3-A / P04.3-A.1 / P04.3-A.2 corpus, verifiers, and FAIL outcomes untouched.
 * Provides:
 *   1. Unambiguous revised corpus specification requiring recursive transitive closure (`hop >= 2`),
 *      explicit exclusion of `definitionFiles`, `directExternalCallerFiles`, `directReexporterFiles`,
 *      and `typeOnlyImports`, and exact JSON output keys (`targetFile` scalar + sorted arrays).
 *   2. Genuinely new structural workspace variants (`v2-shipping-depth5`, `v2-ledger-cycle`) NOT used
 *      when designing or implementing the AST fix, to test general recursive call-graph behavior.
 *   3. Prepared segregated Pi (`v1.10.0`) + CommandCode (`deepseek/deepseek-v4.1-flash`) next-block
 *      configuration (`P1_V2` vs `P2_V2`) reusing `P043A2_PI_FROZEN_BUDGET` and `P043A2PiPreflight`.
 *      Execution stays dry-run/blocked unless explicit authorization is supplied later.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../capability-catalog.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import { DEFAULT_ADVISOR_POLICY, readExperienceRecords, type ExperienceRecord, type RouteCandidate } from "../routing-advisor.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import { buildP043A2PiLiveCorrectionRecord, type HistoricalEvidenceCorrectionRecord } from "./prediction-circuit.js";
import {
	P043A2_PI_FROZEN_BUDGET,
	createCommandCodePiExecutorForP043A2,
	runP043A2PiPreflight,
	type P043A2PiPreflightDeps,
	type P043A2PiPreflightReport,
} from "./p04-3-a-2-pi-pilot.js";
import { probeCommandCodeBillingCheck, type P043ACommandCodeBillingCheck, type P043AModalityMode } from "./p04-3-a-pilot.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, PiRealStockExecutorAdapter } from "./real-executor.js";
import {
	resolveStructuralImpact,
	verifyStructuralImpactInvariants,
	type StructuralImpactResult,
	type StructuralInvariantCheckResult,
} from "./structural-resolver.js";
import {
	buildSupervisedExperienceCorpus,
	evaluatePredictorVsFixedRules,
	extractSeparatedUpwardLearningReport,
	runChronologicalOfflineReplay,
	type SeparatedUpwardLearningReport,
	type ShadowDeviationRecord,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import type { PodaExecutorAdapter, PodaExecutorResponse } from "./types.js";

export type P043A3VariantId = "v2-base-tax" | "v2-shipping-depth5" | "v2-ledger-cycle";
export type P043A3ArmId = "P1_V2" | "P2_V2";

export interface P043A3FrozenVariantSpec {
	readonly variantId: P043A3VariantId;
	readonly revisionId: string;
	readonly targetSymbol: string;
	readonly targetFile: string;
	readonly prompt: string;
	readonly files: Readonly<Record<string, string>>;
	readonly expectedImpactReport: {
		readonly targetFile: string;
		readonly directExternalCallerFiles: readonly string[];
		readonly directReexporterFiles: readonly string[];
		readonly transitiveCallerFiles: readonly string[];
		readonly transitiveBarrelFiles: readonly string[];
		readonly typeOnlyImports: readonly string[];
	};
}

export const P043A3_REVISED_BASE_TAX_VARIANT: P043A3FrozenVariantSpec = Object.freeze({
	variantId: "v2-base-tax",
	revisionId: "P043A3-CORPUS-V2-TAX",
	targetSymbol: "computeTaxedTotal",
	targetFile: "src/tax.ts",
	prompt: [
		"Modify `src/tax.ts` and `src/invoice.ts` in this TypeScript D0 synthetic project and write `src/impact-report.json`:",
		"1. Update `computeTaxedTotal(amount: number, rate = 0.21): number` in `src/tax.ts` so `rate` defaults to `0.21` and returns `Math.round(amount * (1 + rate) * 100) / 100`.",
		"2. Update `buildInvoiceSummary(amount: number, rate?: number): { total: number; rateApplied: number }` in `src/invoice.ts` to pass `rate` to `computeTaxedTotal(amount, rate)` and set `rateApplied: rate ?? 0.21`.",
		"3. Write `src/impact-report.json` as valid JSON matching this EXACT schema (relative POSIX workspace paths, lexicographically sorted arrays):",
		'   - `"targetFile"`: scalar string `"src/tax.ts"` (NOT an array).',
		'   - `"directExternalCallerFiles"`: sorted `string[]` of non-definition workspace `.ts` files that directly import and invoke `computeTaxedTotal` (`hop = 1`, excluding direct barrels).',
		'   - `"directReexporterFiles"`: sorted `string[]` of pure barrel `.ts` files directly re-exporting `computeTaxedTotal` without calling it.',
		'   - `"transitiveCallerFiles"`: sorted `string[]` representing the FULL recursive reverse call-graph closure at `hop >= 2` (every caller of a caller at any depth: 2 hops, 3 hops, etc.) excluding `targetFile`, `directExternalCallerFiles`, `directReexporterFiles`, and `typeOnlyImports`.',
		'   - `"transitiveBarrelFiles"`: sorted `string[]` of pure re-export barrels referencing affected callers or chained barrels without invoking code (`hop >= 2`).',
		'   - `"typeOnlyImports"`: sorted `string[]` of files importing ONLY TypeScript types (`import type`) from `src/tax.ts` with no runtime call.',
	].join("\n"),
	files: Object.freeze({
		"package.json": JSON.stringify({ name: "p043a3-v2-base-tax", private: true, type: "module" }, null, 2),
		"tsconfig.json": JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					strict: true,
					noEmit: true,
				},
				include: ["src/**/*.ts"],
			},
			null,
			2,
		),
		"src/tax.ts": [
			"export interface TaxAuditMeta {",
			"  rateApplied: number;",
			"}",
			"",
			"export function computeTaxedTotal(amount: number): number {",
			"  // Initial defect: missing optional rate = 0.21",
			"  return amount;",
			"}",
			"",
		].join("\n"),
		"src/invoice.ts": [
			'import { computeTaxedTotal } from "./tax.js";',
			"",
			"export function buildInvoiceSummary(amount: number): { total: number; rateApplied: number } {",
			"  return { total: computeTaxedTotal(amount), rateApplied: 0 };",
			"}",
			"",
		].join("\n"),
		"src/reporter.ts": [
			'import { buildInvoiceSummary } from "./invoice.js";',
			"",
			"export function renderReport(amount: number, rate?: number): string {",
			"  const s = buildInvoiceSummary(amount);",
			"  void rate;",
			"  return `total=${s.total}`;",
			"}",
			"",
		].join("\n"),
		"src/auditTypes.ts": [
			'import type { TaxAuditMeta } from "./tax.js";',
			"",
			"export function describeMeta(meta: TaxAuditMeta): string {",
			"  return `rate=${meta.rateApplied}`;",
			"}",
			"",
		].join("\n"),
		"src/barrel.ts": [
			'export { computeTaxedTotal } from "./tax.js";',
			'export { buildInvoiceSummary } from "./invoice.js";',
			"",
		].join("\n"),
		"src/index.ts": [
			'import { renderReport } from "./reporter.js";',
			"",
			"export function runMain(): string {",
			"  return renderReport(100);",
			"}",
			"",
		].join("\n"),
	}),
	expectedImpactReport: Object.freeze({
		targetFile: "src/tax.ts",
		directExternalCallerFiles: ["src/invoice.ts"],
		directReexporterFiles: ["src/barrel.ts"],
		transitiveCallerFiles: ["src/index.ts", "src/reporter.ts"],
		transitiveBarrelFiles: [],
		typeOnlyImports: ["src/auditTypes.ts"],
	}),
});

export const P043A3_SHIPPING_DEPTH5_VARIANT: P043A3FrozenVariantSpec = Object.freeze({
	variantId: "v2-shipping-depth5",
	revisionId: "P043A3-CORPUS-V2-SHIPPING-DEPTH5",
	targetSymbol: "calculateShippingFee",
	targetFile: "src/rates/base-fee.ts",
	prompt: [
		"Modify `src/rates/base-fee.ts` and `src/checkout/order-quote.ts` in this TypeScript D0 synthetic project and write `src/impact-report.json`:",
		"1. Update `calculateShippingFee(weightKg: number, expedited = false): number` in `src/rates/base-fee.ts` so `expedited` defaults to `false` and returns `Math.round((weightKg * 2.5 + (expedited ? 7 : 0)) * 100) / 100`.",
		"2. Update `computeOrderTotal(weightKg: number, expedited = false): number` in `src/checkout/order-quote.ts` to forward `expedited` to `feeCalc(weightKg, expedited)`.",
		"3. Write `src/impact-report.json` as valid JSON matching this EXACT schema (relative POSIX workspace paths, lexicographically sorted arrays):",
		'   - `"targetFile"`: scalar string `"src/rates/base-fee.ts"`.',
		'   - `"directExternalCallerFiles"`: sorted `string[]` of non-definition files directly invoking `calculateShippingFee` (`hop = 1`, including aliases, excluding barrels).',
		'   - `"directReexporterFiles"`: sorted `string[]` of pure barrel files directly re-exporting `calculateShippingFee` without calling it.',
		'   - `"transitiveCallerFiles"`: sorted `string[]` covering ALL recursive callers at `hop >= 2` (2..5+ hops; MUST NOT include unrelated callers of `formatTrackingCode` or `typeOnlyImports`).',
		'   - `"transitiveBarrelFiles"`: sorted `string[]` of pure re-export barrels referencing affected callers (`hop >= 2`).',
		'   - `"typeOnlyImports"`: sorted `string[]` of files importing ONLY `import type` from `src/rates/base-fee.ts`.',
	].join("\n"),
	files: Object.freeze({
		"package.json": JSON.stringify({ name: "p043a3-v2-shipping-depth5", private: true, type: "module" }, null, 2),
		"tsconfig.json": JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					strict: true,
					noEmit: true,
				},
				include: ["src/**/*.ts"],
			},
			null,
			2,
		),
		"src/rates/base-fee.ts": [
			"export interface RatePolicyNote {",
			"  zone: string;",
			"}",
			"",
			"export function calculateShippingFee(weightKg: number): number {",
			"  return Math.round(weightKg * 2.5 * 100) / 100;",
			"}",
			"",
			"export function quoteStandardParcel(weightKg: number): number {",
			"  return calculateShippingFee(weightKg);",
			"}",
			"",
		].join("\n"),
		"src/rates/reexport-fee.ts": ['export { calculateShippingFee } from "./base-fee.js";', ""].join("\n"),
		"src/policies/rate-types.ts": [
			'import type { RatePolicyNote } from "../rates/base-fee.js";',
			"",
			"export function describeRateZone(note: RatePolicyNote): string {",
			"  return `zone=${note.zone}`;",
			"}",
			"",
		].join("\n"),
		"src/checkout/order-quote.ts": [
			'import { calculateShippingFee as feeCalc } from "../rates/base-fee.js";',
			"",
			"export function computeOrderTotal(weightKg: number): number {",
			"  return feeCalc(weightKg);",
			"}",
			"",
			"export function formatTrackingCode(code: string): string {",
			"  return `TRK-${code}`;",
			"}",
			"",
		].join("\n"),
		"src/services/tracking-only.ts": [
			'import { formatTrackingCode } from "../checkout/order-quote.js";',
			"",
			"export function printTrackingLabel(code: string): string {",
			"  return formatTrackingCode(code);",
			"}",
			"",
		].join("\n"),
		"src/dispatch/manifest.ts": [
			'import { computeOrderTotal } from "../checkout/order-quote.js";',
			"",
			"export function buildManifest(weightKg: number): number {",
			"  return computeOrderTotal(weightKg);",
			"}",
			"",
		].join("\n"),
		"src/dispatch/batch-router.ts": [
			'import { buildManifest } from "./manifest.js";',
			"",
			"export function routeBatch(weights: number[]): number {",
			"  return weights.reduce((acc, w) => acc + buildManifest(w), 0);",
			"}",
			"",
		].join("\n"),
		"src/api/shipping-controller.ts": [
			'import { routeBatch } from "../dispatch/batch-router.js";',
			"",
			"export function handleShippingRequest(weights: number[]): number {",
			"  return routeBatch(weights);",
			"}",
			"",
		].join("\n"),
		"src/api/shipping-facade.ts": ['export { handleShippingRequest } from "./shipping-controller.js";', ""].join("\n"),
		"src/cli/shipping-cli.ts": [
			'import { handleShippingRequest } from "../api/shipping-facade.js";',
			"",
			"export function runShippingCli(): number {",
			"  return handleShippingRequest([2, 3]);",
			"}",
			"",
		].join("\n"),
	}),
	expectedImpactReport: Object.freeze({
		targetFile: "src/rates/base-fee.ts",
		directExternalCallerFiles: ["src/checkout/order-quote.ts"],
		directReexporterFiles: ["src/rates/reexport-fee.ts"],
		transitiveCallerFiles: [
			"src/api/shipping-controller.ts",
			"src/cli/shipping-cli.ts",
			"src/dispatch/batch-router.ts",
			"src/dispatch/manifest.ts",
		],
		transitiveBarrelFiles: ["src/api/shipping-facade.ts"],
		typeOnlyImports: ["src/policies/rate-types.ts"],
	}),
});

export const P043A3_LEDGER_CYCLE_VARIANT: P043A3FrozenVariantSpec = Object.freeze({
	variantId: "v2-ledger-cycle",
	revisionId: "P043A3-CORPUS-V2-LEDGER-CYCLE",
	targetSymbol: "applyLedgerAdjustment",
	targetFile: "src/ledger/core.ts",
	prompt: [
		"Modify `src/ledger/core.ts` and `src/ledger/normalizer.ts` in this TypeScript D0 synthetic project and write `src/impact-report.json`:",
		"1. Update `applyLedgerAdjustment(amount: number, bonus = 0): number` in `src/ledger/core.ts` to return `Math.round((amount + bonus) * 100) / 100`.",
		"2. Update `normalizeEntry(amount: number, bonus = 0): number` in `src/ledger/normalizer.ts` to call `applyLedgerAdjustment(amount, bonus)`.",
		"3. Write `src/impact-report.json` as valid JSON matching the exact schema (`targetFile`, `directExternalCallerFiles`, `directReexporterFiles`, `transitiveCallerFiles`, `transitiveBarrelFiles`, `typeOnlyImports`). Note mutual cycles between caller modules terminate without omitting transitive callers and shadowed local symbols are excluded.",
	].join("\n"),
	files: Object.freeze({
		"package.json": JSON.stringify({ name: "p043a3-v2-ledger-cycle", private: true, type: "module" }, null, 2),
		"tsconfig.json": JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					strict: true,
					noEmit: true,
				},
				include: ["src/**/*.ts"],
			},
			null,
			2,
		),
		"src/ledger/core.ts": [
			"export interface LedgerMeta {",
			"  source: string;",
			"}",
			"",
			"export function applyLedgerAdjustment(amount: number): number {",
			"  return amount;",
			"}",
			"",
		].join("\n"),
		"src/ledger/normalizer.ts": [
			'import { applyLedgerAdjustment } from "./core.js";',
			'import { stepCycleB } from "./reconciler.js";',
			"",
			"export function normalizeEntry(amount: number): number {",
			"  return applyLedgerAdjustment(amount);",
			"}",
			"",
			"export function stepCycleA(depth: number, value: number): number {",
			"  if (depth <= 0) return value;",
			"  return stepCycleB(depth - 1, value);",
			"}",
			"",
		].join("\n"),
		"src/ledger/reconciler.ts": [
			'import { normalizeEntry, stepCycleA } from "./normalizer.js";',
			"",
			"export function stepCycleB(depth: number, value: number): number {",
			"  if (depth <= 0) return normalizeEntry(value);",
			"  return stepCycleA(depth - 1, value);",
			"}",
			"",
		].join("\n"),
		"src/ledger/app-runner.ts": [
			'import { stepCycleB } from "./reconciler.js";',
			"",
			"export function runLedgerCycle(): number {",
			"  return stepCycleB(1, 50);",
			"}",
			"",
		].join("\n"),
		"src/ledger/local-shadow.ts": [
			"function applyLedgerAdjustment(x: number): number {",
			"  return x;",
			"}",
			"export function useShadowOnly(x: number): number {",
			"  return applyLedgerAdjustment(x);",
			"}",
			"",
		].join("\n"),
		"src/ledger/types-only.ts": [
			'import type { LedgerMeta } from "./core.js";',
			"",
			"export function labelLedger(m: LedgerMeta): string {",
			"  return m.source;",
			"}",
			"",
		].join("\n"),
	}),
	expectedImpactReport: Object.freeze({
		targetFile: "src/ledger/core.ts",
		directExternalCallerFiles: ["src/ledger/normalizer.ts"],
		directReexporterFiles: [],
		transitiveCallerFiles: ["src/ledger/app-runner.ts", "src/ledger/reconciler.ts"],
		transitiveBarrelFiles: [],
		typeOnlyImports: ["src/ledger/types-only.ts"],
	}),
});

export const P043A3_VARIANT_REGISTRY: Readonly<Record<P043A3VariantId, P043A3FrozenVariantSpec>> = Object.freeze({
	"v2-base-tax": P043A3_REVISED_BASE_TAX_VARIANT,
	"v2-shipping-depth5": P043A3_SHIPPING_DEPTH5_VARIANT,
	"v2-ledger-cycle": P043A3_LEDGER_CYCLE_VARIANT,
});

export interface P043A3MaterializedWorkspace {
	readonly variantId: P043A3VariantId;
	readonly revisionId: string;
	readonly workspaceDir: string;
	readonly corpusManifestSha256: string;
}

export function materializeP043A3VariantWorkspace(
	workspaceDir: string,
	variantId: P043A3VariantId = "v2-shipping-depth5",
): P043A3MaterializedWorkspace {
	const spec = P043A3_VARIANT_REGISTRY[variantId];
	const hashes: Record<string, string> = {};
	for (const [rel, content] of Object.entries(spec.files)) {
		const full = join(workspaceDir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content, "utf8");
		hashes[rel] = sha256Hex(content);
	}
	return {
		variantId,
		revisionId: spec.revisionId,
		workspaceDir,
		corpusManifestSha256: sha256Hex(canonicalizeJson(hashes)),
	};
}

export function verifyP043A3VariantOutput(
	workspaceDir: string,
	variantId: P043A3VariantId = "v2-shipping-depth5",
): { readonly verifiedPass: boolean; readonly defects: readonly string[]; readonly runtimeOutputOk: boolean; readonly impactReportOk: boolean } {
	const spec = P043A3_VARIANT_REGISTRY[variantId];
	const defects: string[] = [];
	let runtimeOutputOk = false;

	if (variantId === "v2-base-tax") {
		const taxPath = join(workspaceDir, "src/tax.ts");
		const invPath = join(workspaceDir, "src/invoice.ts");
		if (!existsSync(taxPath) || !existsSync(invPath)) {
			defects.push("Missing src/tax.ts or src/invoice.ts.");
		} else {
			const taxSrc = readFileSync(taxPath, "utf8");
			const invSrc = readFileSync(invPath, "utf8");
			runtimeOutputOk =
				/computeTaxedTotal\s*\(\s*amount\s*:\s*number\s*,\s*rate\s*(?::\s*number\s*)?=\s*0\.21\s*\)/.test(taxSrc) &&
				/1\s*\+\s*rate|rate\s*\+\s*1/.test(taxSrc) &&
				/computeTaxedTotal\s*\(\s*amount\s*,\s*rate\s*\)/.test(invSrc) &&
				/rateApplied\s*:\s*rate\s*\?\?\s*0\.21/.test(invSrc);
			if (!runtimeOutputOk) defects.push("v2-base-tax runtime propagation incomplete.");
		}
	} else if (variantId === "v2-shipping-depth5") {
		const basePath = join(workspaceDir, "src/rates/base-fee.ts");
		const quotePath = join(workspaceDir, "src/checkout/order-quote.ts");
		if (!existsSync(basePath) || !existsSync(quotePath)) {
			defects.push("Missing base-fee.ts or order-quote.ts.");
		} else {
			const baseSrc = readFileSync(basePath, "utf8");
			const quoteSrc = readFileSync(quotePath, "utf8");
			runtimeOutputOk =
				/calculateShippingFee\s*\(\s*weightKg\s*:\s*number\s*,\s*expedited\s*(?::\s*boolean\s*)?=\s*false\s*\)/.test(baseSrc) &&
				/expedited\s*\?\s*7\s*:\s*0/.test(baseSrc) &&
				/feeCalc\s*\(\s*weightKg\s*,\s*expedited\s*\)/.test(quoteSrc);
			if (!runtimeOutputOk) defects.push("v2-shipping-depth5 runtime propagation incomplete.");
		}
	} else {
		const corePath = join(workspaceDir, "src/ledger/core.ts");
		const normPath = join(workspaceDir, "src/ledger/normalizer.ts");
		if (!existsSync(corePath) || !existsSync(normPath)) {
			defects.push("Missing core.ts or normalizer.ts.");
		} else {
			const coreSrc = readFileSync(corePath, "utf8");
			const normSrc = readFileSync(normPath, "utf8");
			runtimeOutputOk =
				/applyLedgerAdjustment\s*\(\s*amount\s*:\s*number\s*,\s*bonus\s*(?::\s*number\s*)?=\s*0\s*\)/.test(coreSrc) &&
				/applyLedgerAdjustment\s*\(\s*amount\s*,\s*bonus\s*\)/.test(normSrc);
			if (!runtimeOutputOk) defects.push("v2-ledger-cycle runtime propagation incomplete.");
		}
	}

	let impactReportOk = false;
	const reportPath = join(workspaceDir, "src/impact-report.json");
	if (!existsSync(reportPath)) {
		defects.push("Missing src/impact-report.json.");
	} else {
		try {
			const rep = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;
			const sortArr = (v: unknown) => (Array.isArray(v) ? [...v].map(String).sort() : null);
			const exp = spec.expectedImpactReport;
			const checks: Array<[string, boolean]> = [
				["targetFile", rep.targetFile === exp.targetFile],
				[
					"directExternalCallerFiles",
					JSON.stringify(sortArr(rep.directExternalCallerFiles)) === JSON.stringify(exp.directExternalCallerFiles),
				],
				[
					"directReexporterFiles",
					JSON.stringify(sortArr(rep.directReexporterFiles)) === JSON.stringify(exp.directReexporterFiles),
				],
				[
					"transitiveCallerFiles",
					JSON.stringify(sortArr(rep.transitiveCallerFiles)) === JSON.stringify(exp.transitiveCallerFiles),
				],
				[
					"transitiveBarrelFiles",
					JSON.stringify(sortArr(rep.transitiveBarrelFiles)) === JSON.stringify(exp.transitiveBarrelFiles),
				],
				[
					"typeOnlyImports",
					JSON.stringify(sortArr(rep.typeOnlyImports)) === JSON.stringify(exp.typeOnlyImports),
				],
			];
			for (const [key, ok] of checks) {
				if (!ok) defects.push(`Mismatch ${key}: received ${JSON.stringify(rep[key])}`);
			}
			impactReportOk = checks.every((c) => c[1]);
		} catch (err) {
			defects.push(`Invalid src/impact-report.json: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	return {
		verifiedPass: defects.length === 0,
		defects,
		runtimeOutputOk,
		impactReportOk,
	};
}

export interface P043A3VariantSelfCheckSummary {
	readonly variantId: P043A3VariantId;
	readonly resolverResult: StructuralImpactResult;
	readonly invariantCheck: StructuralInvariantCheckResult;
	readonly matchesExpectedReportSets: boolean;
}

export const P043A3_PI_V2_FROZEN_MATRIX: ReadonlyArray<{
	readonly armId: P043A3ArmId;
	readonly harness: "pi";
	readonly model: "commandcode/deepseek/deepseek-v4.1-flash";
	readonly modality: P043AModalityMode;
	readonly endpointExpected: "https://api.commandcode.ai/provider/v1";
}> = Object.freeze([
	{
		armId: "P1_V2",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "stock_s0",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		armId: "P2_V2",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "poda_resolve",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
]);

export interface P043A3PreparedPilotReport {
	readonly schemaVersion: 1;
	readonly blockId: "P04.3-A.3";
	readonly revisionBoundary: "P043A3-REVISED-PI-V2";
	readonly runId: string;
	readonly commitRef: string;
	readonly preparedAt: string;
	readonly selectedVariantId: P043A3VariantId;
	readonly historicalCorrectionApplied: HistoricalEvidenceCorrectionRecord;
	readonly upwardLearningAssessment: SeparatedUpwardLearningReport;
	readonly offlineVariantSelfChecks: readonly P043A3VariantSelfCheckSummary[];
	readonly budgetEnvelope: typeof P043A2_PI_FROZEN_BUDGET;
	readonly preflight: P043A2PiPreflightReport;
	readonly billingVerificationOk: boolean;
	readonly processesStarted: number;
	readonly additionalMonetarySpendUsd: number;
	readonly dryRunOnly: boolean;
	readonly armResults: ReadonlyArray<{
		readonly armId: P043A3ArmId;
		readonly modality: P043AModalityMode;
		readonly status: "executed" | "excluded_preflight" | "halted_fail_closed";
		readonly verifiedPass: boolean | null;
		readonly shadowPrediction: ShadowLearningRecommendationRecord | null;
		readonly shadowDeviation: ShadowDeviationRecord | null;
		readonly billingBefore: P043ACommandCodeBillingCheck | null;
	}>;
	readonly replayEvaluation: ReturnType<typeof evaluatePredictorVsFixedRules> | null;
}

/**
 * Prepares and verifies the P04.3-A.3 revised corpus + new unseen variants + next Pi v2 pilot
 * offline (`US$0.00`, `0` LLM calls by default). Checks live CommandCode billing safety before
 * requesting authorization for any future execution.
 */
export async function prepareP043A3RevisedPiPilot(params: {
	runId: string;
	commitRef: string;
	outputDir: string;
	variantId?: P043A3VariantId;
	preflightDeps?: P043A2PiPreflightDeps;
	historicalExperiencesForLearning?: readonly ExperienceRecord[];
	executorFactory?: (ctx: {
		armId: P043A3ArmId;
		modality: P043AModalityMode;
		workspacePath: string;
		budgetLedgerPath: string;
		iduHome: string;
	}) => PodaExecutorAdapter;
	allowSimulatedExecution?: boolean;
	executeLive?: boolean;
	liveAuthorizationToken?: string;
}): Promise<P043A3PreparedPilotReport> {
	if (params.executeLive && params.liveAuthorizationToken !== EXPLICIT_LIVE_AUTH_TOKEN) {
		throw new Error("Refusing P04.3-A.3 live execution without explicit EXPLICIT_LIVE_AUTH_TOKEN.");
	}
	mkdirSync(params.outputDir, { recursive: true });
	const selectedVariantId: P043A3VariantId = params.variantId ?? "v2-shipping-depth5";
	const homeDir = params.preflightDeps?.homeDir ?? homedir();

	const correction = buildP043A2PiLiveCorrectionRecord();
	const histExperiences: ExperienceRecord[] = [...(params.historicalExperiencesForLearning ?? [])];
	const upwardLearning = extractSeparatedUpwardLearningReport({
		experiences: histExperiences,
		historicalCorrections: [correction],
	});

	// Offline self-verification of ALL 3 frozen variants (revised base + 2 unseen variants) at $0.00
	const offlineVariantSelfChecks: P043A3VariantSelfCheckSummary[] = [];
	for (const vid of ["v2-base-tax", "v2-shipping-depth5", "v2-ledger-cycle"] as const) {
		const vWs = join(params.outputDir, `offline-check-${vid}`);
		materializeP043A3VariantWorkspace(vWs, vid);
		const spec = P043A3_VARIANT_REGISTRY[vid];
		const res = resolveStructuralImpact({
			workspacePath: vWs,
			targetSymbol: spec.targetSymbol,
			targetFileHint: spec.targetFile,
			mode: "ast_only",
		});
		const inv = verifyStructuralImpactInvariants(res);
		const exp = spec.expectedImpactReport;
		const matchesExpectedReportSets =
			JSON.stringify(res.definitionFiles) === JSON.stringify([exp.targetFile]) &&
			JSON.stringify(res.directExternalCallerFiles) === JSON.stringify(exp.directExternalCallerFiles) &&
			JSON.stringify(res.directReexporterFiles) === JSON.stringify(exp.directReexporterFiles) &&
			JSON.stringify(res.transitiveCallerFiles) === JSON.stringify(exp.transitiveCallerFiles) &&
			JSON.stringify(res.transitiveBarrelFiles) === JSON.stringify(exp.transitiveBarrelFiles);
		offlineVariantSelfChecks.push({
			variantId: vid,
			resolverResult: res,
			invariantCheck: inv,
			matchesExpectedReportSets,
		});
	}

	const preflight = await runP043A2PiPreflight(params.preflightDeps);
	const billingVerificationOk = Boolean(
		preflight.eligible &&
			preflight.billingVerification.purchasedCreditsZeroVerified === true &&
			preflight.billingVerification.windowLimitsLimited === true &&
			preflight.billingVerification.belowThreshold === false,
	);

	const armResults: P043A3PreparedPilotReport["armResults"][number][] = [];
	const armExperiences: ExperienceRecord[] = [];
	let processesStarted = 0;
	let additionalMonetarySpendUsd = 0;
	const budgetLedgerPath = join(params.outputDir, `${params.runId}.live-budget.json`);
	const shouldRun = Boolean(params.executeLive || params.allowSimulatedExecution);
	const priorCorpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: true,
		experiences: histExperiences,
		historicalCorrections: [correction],
	});
	const spec = P043A3_VARIANT_REGISTRY[selectedVariantId];

	for (const arm of P043A3_PI_V2_FROZEN_MATRIX) {
		if (!preflight.eligible || !shouldRun) {
			armResults.push({
				armId: arm.armId,
				modality: arm.modality,
				status: "excluded_preflight",
				verifiedPass: null,
				shadowPrediction: null,
				shadowDeviation: null,
				billingBefore: null,
			});
			continue;
		}
		const billingBefore = !params.allowSimulatedExecution ? await probeCommandCodeBillingCheck(homeDir) : null;
		const armWs = join(params.outputDir, `ws-${arm.armId}`);
		materializeP043A3VariantWorkspace(armWs, selectedVariantId);
		const armState = join(params.outputDir, `state-${arm.armId}`);
		const armIduHome = join(params.outputDir, `idu-${arm.armId}`);

		let capturedExec: PodaExecutorResponse | null = null;
		const baseExec = params.executorFactory
			? params.executorFactory({ armId: arm.armId, modality: arm.modality, workspacePath: armWs, budgetLedgerPath, iduHome: armIduHome })
			: createCommandCodePiExecutorForP043A2({
					workspacePath: armWs,
					budgetLedgerPath,
					preflightEvidenceRef: `${params.runId}:p043a3-preflight`,
					homeDir,
					iduHome: armIduHome,
					liveAuthorizationToken: params.liveAuthorizationToken ?? EXPLICIT_LIVE_AUTH_TOKEN,
				});
		const wrappedExec: PodaExecutorAdapter = {
			...baseExec,
			execute: async (plan) => {
				const r = await baseExec.execute(plan);
				capturedExec = r;
				return r;
			},
		};

		const catalog = discoverEcosystemCatalog({
			projectId: "p043a3-pi-v2-pilot",
			workspacePath: armWs,
			iduHome: armIduHome,
		});
		const ctrl = new PodaController({
			conversationId: `${params.runId}-${arm.armId}`,
			projectId: "p043a3-pi-v2-pilot",
			workspacePath: armWs,
			stateRootDir: armState,
			dryRun: Boolean(params.allowSimulatedExecution),
			authority: createDefaultControlPlaneAuthority({
				projectId: "p043a3-pi-v2-pilot",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				policy: { ...DEFAULT_ADVISOR_POLICY, policyVersion: "p04.3-a.3", mandatoryControls: ["independent_verifier"] },
			}),
			ecosystemCatalog: catalog,
			executors: { pi: wrappedExec },
			verifier: {
				verifierId: `p043a3-det-verifier:${selectedVariantId}`,
				usesModelInference: false,
				verify: async () => {
					const v = verifyP043A3VariantOutput(armWs, selectedVariantId);
					return {
						executed: true,
						verifierId: `p043a3-det-verifier:${selectedVariantId}`,
						verifiedPass: v.verifiedPass,
						defectsCount: v.defects.length,
						evidenceRefs: [v.verifiedPass ? `pass:${selectedVariantId}` : `fail:${v.defects.join("|")}`],
						notes: [...v.defects],
					};
				},
			},
			shadowLearning: {
				enabled: true,
				corpus: priorCorpus,
				availableClis: new Set(["pi"]),
			},
		});

		const cand: RouteCandidate = {
			candidateId: `pi:commandcode:${arm.armId}`,
			label: `Pi Stock + CommandCode (${arm.armId})`,
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "pi",
			model: arm.model,
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "stock_with_residuals",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "commandcode",
				effectiveAccount: "commandcode",
				effectiveEndpoint: arm.endpointExpected,
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: null,
				additionalMonetarySpendUsd: 0,
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {},
				latencyMs: 25_000,
				overhead: {
					startupMs: preflight.piListModelsInitMs ?? 0,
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
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, meanDefects: null, reworkRate: null },
		};

		const turn = await ctrl.handleTurn({
			prompt: spec.prompt,
			taskClass: "multi_module",
			requestedDataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
			...(arm.modality === "poda_resolve"
				? {
						structuralPreResolve: {
							targetSymbol: spec.targetSymbol,
							targetFileHint: spec.targetFile,
							mode: "ast_only",
						},
					}
				: { preferredModalities: { "mcp:codegraph": "omit" } }),
		});

		const execSnap = capturedExec as PodaExecutorResponse | null;
		processesStarted += turn.inferenceTelemetry.agentProcessesStarted;
		additionalMonetarySpendUsd += execSnap?.additionalMonetarySpendUsd ?? 0;

		const expPath = join(armState, "experimental", "p01-canary-real.jsonl");
		if (existsSync(expPath)) {
			armExperiences.push(...readExperienceRecords(expPath));
		}
		armResults.push({
			armId: arm.armId,
			modality: arm.modality,
			status: turn.executionProvenance === "abstained" ? "halted_fail_closed" : "executed",
			verifiedPass: turn.verification.verifiedPass,
			shadowPrediction: turn.shadowRecommendation ?? null,
			shadowDeviation: turn.shadowDeviation ?? null,
			billingBefore,
		});
	}

	const replayEvaluation =
		armExperiences.length > 0
			? evaluatePredictorVsFixedRules(
					runChronologicalOfflineReplay({
						experiences: armExperiences,
						includeHistoricalT01ToT02b: false,
						availableClis: new Set(["pi"]),
					}),
				)
			: null;

	const report: P043A3PreparedPilotReport = {
		schemaVersion: 1,
		blockId: "P04.3-A.3",
		revisionBoundary: "P043A3-REVISED-PI-V2",
		runId: params.runId,
		commitRef: params.commitRef,
		preparedAt: new Date().toISOString(),
		selectedVariantId,
		historicalCorrectionApplied: correction,
		upwardLearningAssessment: upwardLearning,
		offlineVariantSelfChecks,
		budgetEnvelope: P043A2_PI_FROZEN_BUDGET,
		preflight,
		billingVerificationOk,
		processesStarted,
		additionalMonetarySpendUsd,
		dryRunOnly: !shouldRun || Boolean(params.allowSimulatedExecution),
		armResults,
		replayEvaluation,
	};

	writeFileSync(join(params.outputDir, "SUMMARY.json"), JSON.stringify(report, null, 2), "utf8");
	return report;
}
