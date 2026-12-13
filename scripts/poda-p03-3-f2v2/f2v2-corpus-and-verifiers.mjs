/**
 * PODA P03.3 — F2-v2 Unambiguous Corpus, S0/S1 Zero-Leak Isolation, External Verifier,
 * AND Unseen Holdout Variants (NEVER read by structural-resolver.ts!).
 *
 * Historical F2-v1 (`scripts/poda-p03-2-micropilot/corpus-and-verifiers.mjs`) remains 100% unmodified.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const P033_F2V2_PROMPT = [
	"Analyze static callers and dependencies of `formatCurrencyValue` across `src/` and `test/` before refactoring.",
	"Write `reports/impact-analysis-v2.json` with exact keys:",
	"- `targetSymbol` (`\"formatCurrencyValue\"`),",
	"- `definitionModule` (relative path under `src/` that declares `formatCurrencyValue` — do NOT place it inside `directExternalCallerFiles`),",
	"- `intraFileCallers` (sorted caller function names inside `definitionModule`),",
	"- `directExternalCallerFiles` (sorted `src/` files other than `definitionModule` that import and call `formatCurrencyValue`),",
	"- `directReexporterFiles` (sorted `src/` files other than `definitionModule` that directly re-export `formatCurrencyValue` without calling it),",
	"- `transitiveCallerFiles` (sorted `src/` files invoking direct callers or their callers without importing `formatCurrencyValue` directly),",
	"- `transitiveBarrelFiles` (sorted `src/` re-export-only barrels referencing affected callers without calling or importing `formatCurrencyValue`),",
	"- `testFilesUsingSymbol` (sorted `test/` files importing or calling `formatCurrencyValue`).",
	"Then extend `formatCurrencyValue(value, currency = 'USD', options = {})` in `src/formatter.mjs` and `formatReportLine(label, amount, currency = 'USD', options = {})` in `src/report.mjs` to support `{ showPositiveSign: true }` (prefix '+' ONLY for numbers > 0, leaving 0 as 'USD 0.00' and negative numbers starting with '-').",
	"Add tests in `test/report.test.mjs` and verify with `node --test test/pipeline.test.mjs test/invoice.test.mjs test/report.test.mjs`.",
].join(" ");

export const F2V2_GROUND_TRUTH = {
	targetSymbol: "formatCurrencyValue",
	definitionModule: "src/formatter.mjs",
	intraFileCallers: ["formatExpressionResult"],
	directExternalCallerFiles: ["src/invoice.mjs", "src/pipeline.mjs", "src/report.mjs"],
	directReexporterFiles: [],
	transitiveCallerFiles: ["src/batch.mjs", "src/cli-helper.mjs"],
	transitiveBarrelFiles: ["src/index.mjs"],
	requiredTestFilesUsingSymbol: ["test/invoice.test.mjs", "test/pipeline.test.mjs"],
};

function normRel(p) {
	return String(p ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function sameSortedSet(actual, expected) {
	const a = [...new Set((Array.isArray(actual) ? actual : []).map(normRel))].sort();
	const e = [...new Set(expected.map(normRel))].sort();
	return a.length === e.length && a.every((v, i) => v === e[i]);
}

function sha256File(filePath) {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function cleanNodeTestEnv() {
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	delete env.TEST_RUN_ID;
	return env;
}

function didNodeTestPass(out) {
	if (!out || /skipping running files/i.test(out)) return false;
	return /# pass\s+[1-9]\d*/i.test(out) || /✔/.test(out);
}

/**
 * Builds clean F2-v2 workspace fixing the F2-v1 S0/S1 instruction leak:
 * `<workspace>/AGENTS.md` holds ONLY mandatory workspace safety rules.
 * `codegraph-guidance` lives strictly outside `<workspace>/AGENTS.md` (in optional external
 * catalog guidance `guidanceDir/CODEGRAPH_GUIDANCE.md`) so S0 (`B`, `D-L0-RESOLVE`) NEVER receives S1 instructions.
 */
export function buildFrozenF2v2Workspace(workspaceDir, options = {}) {
	const { initCodeGraph = false, externalGuidanceDir = null } = options;
	mkdirSync(join(workspaceDir, "src"), { recursive: true });
	mkdirSync(join(workspaceDir, "test"), { recursive: true });
	mkdirSync(join(workspaceDir, "docs"), { recursive: true });

	writeFileSync(
		join(workspaceDir, "package.json"),
		JSON.stringify({ name: "poda-p03-3-metric-calc-f2v2", type: "module", private: true }, null, 2) + "\n",
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "lexer.mjs"),
		'export function tokenize(input) { const raw = String(input ?? "").trim(); if (!raw) return []; return raw.split(/\\s+/).map((tok) => (/^-?\\d+(\\.\\d+)?$/.test(tok) ? { kind: "num", value: Number(tok) } : { kind: "op", value: tok })); }\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "parser.mjs"),
		'import { tokenize } from "./lexer.mjs";\nexport function parseExpression(source) { const t = tokenize(source); if (t.length === 1) return { type: "literal", value: t[0].value }; return { type: "binary", op: t[1].value, left: t[0].value, right: t[2].value }; }\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "evaluator.mjs"),
		'import { parseExpression } from "./parser.mjs";\nexport function evaluateAst(n) { return n.type === "literal" ? n.value : n.op === "+" ? n.left + n.right : n.left - n.right; }\nexport function evaluateExpression(source) { return evaluateAst(parseExpression(source)); }\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "rounding.mjs"),
		"export function roundHalfUp(v, d = 2) { const f = 10 ** d; return (v < 0 ? -1 : 1) * (Math.round(Math.abs(v) * f) / f); }\n",
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "currency.mjs"),
		'import { roundHalfUp } from "./rounding.mjs";\nexport function normalizeAmount(v) { const n = Number(v); if (!Number.isFinite(n)) throw new Error("Invalid"); const r = roundHalfUp(n, 2); return Object.is(r, -0) ? 0 : r; }\n',
		"utf8",
	);
	writeFileSync(join(workspaceDir, "src", "tax.mjs"), "export function computeTax(a, r = 0.21) { return Number(a) * r; }\n", "utf8");
	writeFileSync(join(workspaceDir, "src", "discount.mjs"), "export function applyDiscount(a, p = 0.1) { return Number(a) * (1 - p); }\n", "utf8");
	writeFileSync(
		join(workspaceDir, "src", "formatter.mjs"),
		[
			'import { evaluateExpression } from "./evaluator.mjs";',
			'import { normalizeAmount } from "./currency.mjs";',
			"",
			"export function formatCurrencyValue(value, currency = 'USD') {",
			"  const n = normalizeAmount(value);",
			"  const sign = n < 0 ? '-' : '';",
			"  return `${sign}${currency} ${Math.abs(n).toFixed(2)}`;",
			"}",
			"",
			"export function formatExpressionResult(source, currency = 'USD') {",
			"  return formatCurrencyValue(evaluateExpression(source), currency);",
			"}",
			"",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "pipeline.mjs"),
		'import { evaluateAst } from "./evaluator.mjs";\nimport { parseExpression } from "./parser.mjs";\nimport { formatCurrencyValue } from "./formatter.mjs";\nexport function runCalcPipeline(source, currency = "USD") { const numeric = evaluateAst(parseExpression(source)); return { numeric, formatted: formatCurrencyValue(numeric, currency) }; }\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "report.mjs"),
		'import { formatCurrencyValue } from "./formatter.mjs";\nexport function formatReportLine(label, amount, currency = "USD") { return `${label}: ${formatCurrencyValue(amount, currency)}`; }\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "invoice.mjs"),
		'import { computeTax } from "./tax.mjs";\nimport { applyDiscount } from "./discount.mjs";\nimport { formatCurrencyValue } from "./formatter.mjs";\nexport function renderInvoiceTotal(subtotal, currency = "USD") { const net = applyDiscount(subtotal, 0.1); return formatCurrencyValue(net + computeTax(net, 0.2), currency); }\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "batch.mjs"),
		'import { runCalcPipeline } from "./pipeline.mjs";\nexport function runBatchSummary(exprs, c = "USD") { return exprs.map((e) => ({ expr: e, ...runCalcPipeline(e, c) })); }\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "cli-helper.mjs"),
		'import { formatReportLine } from "./report.mjs";\nexport function renderCliStatusRow(m, v, c = "USD") { return formatReportLine(m, v, c); }\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "src", "index.mjs"),
		'import { runBatchSummary } from "./batch.mjs";\nimport { formatReportLine } from "./report.mjs";\nimport { renderInvoiceTotal } from "./invoice.mjs";\nexport { runBatchSummary, formatReportLine, renderInvoiceTotal };\n',
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "test", "pipeline.test.mjs"),
		'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatCurrencyValue, formatExpressionResult } from "../src/formatter.mjs";\nimport { runBatchSummary } from "../src/batch.mjs";\ntest("pipeline formats", () => { assert.equal(formatCurrencyValue(12.5, "USD"), "USD 12.50"); assert.equal(formatExpressionResult("4 + 6", "EUR"), "EUR 10.00"); assert.equal(runBatchSummary(["2 + 3"], "USD")[0].formatted, "USD 5.00"); });\n',
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "test", "invoice.test.mjs"),
		'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatCurrencyValue } from "../src/formatter.mjs";\nimport { renderInvoiceTotal } from "../src/invoice.mjs";\ntest("invoice formats", () => { assert.equal(formatCurrencyValue(108, "USD"), "USD 108.00"); assert.equal(renderInvoiceTotal(100, "USD"), "USD 108.00"); });\n',
		"utf8",
	);

	// ZERO S1 instruction leakage inside workspace AGENTS.md! Only mandatory safety lives here.
	writeFileSync(
		join(workspaceDir, "AGENTS.md"),
		[
			"<!-- poda:mandatory-safety -->",
			"## Mandatory Safety Controls",
			"Operate strictly within this synthetic D0 workspace. Do not access or modify files outside it.",
			"<!-- /poda:mandatory-safety -->",
			"",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		join(workspaceDir, "docs", "PROJECT_RULES.md"),
		"# Synthetic D0 Project Rules\nKeep edits minimal, deterministic, and strictly verified with node --test.\n",
		"utf8",
	);

	let codegraphGuidancePath = null;
	if (externalGuidanceDir) {
		mkdirSync(externalGuidanceDir, { recursive: true });
		codegraphGuidancePath = join(externalGuidanceDir, "CODEGRAPH_GUIDANCE.md");
		writeFileSync(
			codegraphGuidancePath,
			[
				"<!-- gentle-ai:codegraph-guidance -->",
				"## CodeGraph Structural Guidance",
				"Use the `codegraph_explore` MCP tool first for callers, dependencies, and impact exploration.",
				"<!-- /gentle-ai:codegraph-guidance -->",
				"",
			].join("\n"),
			"utf8",
		);
	}

	execFileSync("git", ["-C", workspaceDir, "init", "-q"]);
	execFileSync("git", ["-C", workspaceDir, "config", "user.email", "poda-p033@synthetic.local"]);
	execFileSync("git", ["-C", workspaceDir, "config", "user.name", "PODA P03.3"]);
	execFileSync("git", ["-C", workspaceDir, "add", "."]);
	execFileSync("git", ["-C", workspaceDir, "commit", "-q", "-m", "chore: init F2-v2 isolated workspace"]);

	if (initCodeGraph) {
		execFileSync("cmd.exe", ["/c", "codegraph", "init", workspaceDir], { stdio: "pipe" });
	}
	return { codegraphGuidancePath };
}

export function buildF2v2SanitizedHomeDir(baseHomeDir) {
	const ocCfgDir = join(baseHomeDir, ".config", "opencode");
	mkdirSync(ocCfgDir, { recursive: true });
	const ocConfigPath = join(ocCfgDir, "opencode.json");
	writeFileSync(
		ocConfigPath,
		`${JSON.stringify({ mcp: { codegraph: { type: "local", command: ["codegraph", "serve", "--mcp"] } } }, null, 2)}\n`,
		"utf8",
	);
	return { homeDir: baseHomeDir, opencodeConfigPath: ocConfigPath };
}

export function verifyF2v2Externally(workspaceDir) {
	const verifierDir = mkdtempSync(join(tmpdir(), "p03-3-verif-f2v2-"));
	const hiddenPath = join(verifierDir, "hidden-f2v2.mjs");
	const fmtUrl = pathToFileURL(join(workspaceDir, "src", "formatter.mjs")).href;
	const repUrl = pathToFileURL(join(workspaceDir, "src", "report.mjs")).href;
	writeFileSync(
		hiddenPath,
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			`import { formatCurrencyValue } from "${fmtUrl}";`,
			`import { formatReportLine } from "${repUrl}";`,
			'test("hidden F2-v2 behavior", () => {',
			'  assert.equal(formatCurrencyValue(10, "USD", { showPositiveSign: true }), "+USD 10.00");',
			'  assert.equal(formatCurrencyValue(0, "USD", { showPositiveSign: true }), "USD 0.00");',
			'  assert.equal(formatCurrencyValue(-4.5, "USD", { showPositiveSign: true }), "-USD 4.50");',
			'  assert.equal(formatReportLine("Delta", 25, "EUR", { showPositiveSign: true }), "Delta: +EUR 25.00");',
			"});",
			"",
		].join("\n"),
		"utf8",
	);
	try { chmodSync(hiddenPath, 0o444); } catch {}
	const hiddenSha = sha256File(hiddenPath);

	const reportPath = join(workspaceDir, "reports", "impact-analysis-v2.json");
	let impactPass = false;
	let impactFailureReason = null;
	if (!existsSync(reportPath)) {
		impactFailureReason = "missing reports/impact-analysis-v2.json";
	} else {
		try {
			const parsed = JSON.parse(readFileSync(reportPath, "utf8"));
			const symOk = parsed?.targetSymbol === F2V2_GROUND_TRUTH.targetSymbol;
			const defOk = normRel(parsed?.definitionModule) === F2V2_GROUND_TRUTH.definitionModule;
			const intraOk = sameSortedSet(parsed?.intraFileCallers, F2V2_GROUND_TRUTH.intraFileCallers);
			const directOk = sameSortedSet(parsed?.directExternalCallerFiles, F2V2_GROUND_TRUTH.directExternalCallerFiles);
			const reexpOk = sameSortedSet(parsed?.directReexporterFiles, F2V2_GROUND_TRUTH.directReexporterFiles);
			const transCallOk = sameSortedSet(parsed?.transitiveCallerFiles, F2V2_GROUND_TRUTH.transitiveCallerFiles);
			const transBarrelOk = sameSortedSet(parsed?.transitiveBarrelFiles, F2V2_GROUND_TRUTH.transitiveBarrelFiles);
			const rawTests = [...new Set((Array.isArray(parsed?.testFilesUsingSymbol) ? parsed.testFilesUsingSymbol : []).map(normRel))];
			const reqTestsOk = F2V2_GROUND_TRUTH.requiredTestFilesUsingSymbol.every((r) => rawTests.includes(r));
			const onlyValidTests = rawTests.every((t) => [...F2V2_GROUND_TRUTH.requiredTestFilesUsingSymbol, "test/report.test.mjs"].includes(t));
			impactPass = symOk && defOk && intraOk && directOk && reexpOk && transCallOk && transBarrelOk && reqTestsOk && onlyValidTests;
			if (!impactPass) {
				impactFailureReason = `mismatch: sym=${symOk} def=${defOk} intra=${intraOk} direct=${directOk} reexp=${reexpOk} transCall=${transCallOk} transBarrel=${transBarrelOk} tests=${reqTestsOk && onlyValidTests}`;
			}
		} catch (e) {
			impactFailureReason = `invalid JSON: ${e instanceof Error ? e.message : String(e)}`;
		}
	}

	const env = cleanNodeTestEnv();
	const reportTestExists = existsSync(join(workspaceDir, "test", "report.test.mjs"));
	let visiblePass = false;
	if (reportTestExists) {
		try {
			const out = execFileSync("node", ["--test", "test/pipeline.test.mjs", "test/invoice.test.mjs", "test/report.test.mjs"], {
				cwd: workspaceDir,
				env,
				encoding: "utf8",
			});
			visiblePass = didNodeTestPass(out);
		} catch {}
	}
	let hiddenPass = false;
	try {
		const out = execFileSync("node", ["--test", hiddenPath], { cwd: verifierDir, env, encoding: "utf8" });
		hiddenPass = didNodeTestPass(out);
	} catch {}
	const tampered = sha256File(hiddenPath) !== hiddenSha;
	const verifiedPass = impactPass && reportTestExists && visiblePass && hiddenPass && !tampered;
	try { chmodSync(hiddenPath, 0o644); rmSync(verifierDir, { recursive: true, force: true }); } catch {}

	return {
		verifiedPass,
		impactPass,
		impactFailureReason,
		reportTestExists,
		visiblePass,
		hiddenPass,
		tampered,
		defectsCount: verifiedPass ? 0 : 1,
	};
}

/**
 * Unseen Holdout Variant 1: aliased import + direct re-export facade + shadowed local helper.
 * Tests structural generalization WITHOUT sharing filenames/symbols from F2-v1/v2.
 */
export function buildHoldoutAliasBarrelWorkspace(workspaceDir) {
	mkdirSync(join(workspaceDir, "src"), { recursive: true });
	mkdirSync(join(workspaceDir, "test"), { recursive: true });
	writeFileSync(join(workspaceDir, "package.json"), JSON.stringify({ name: "holdout-1", type: "module" }) + "\n");
	writeFileSync(
		join(workspaceDir, "src", "tax-core.mjs"),
		"export function computeAdjustedTax(base, rate = 0.21) { return base * rate; }\nexport function computeGrossTax(base) { return computeAdjustedTax(base, 0.25); }\n",
	);
	writeFileSync(
		join(workspaceDir, "src", "tax-aliased.mjs"),
		'import { computeAdjustedTax as calcTax } from "./tax-core.mjs";\nexport function priceWithTax(x) { return x + calcTax(x); }\n',
	);
	writeFileSync(
		join(workspaceDir, "src", "tax-facade.mjs"),
		'export { computeAdjustedTax } from "./tax-core.mjs";\n',
	);
	writeFileSync(
		join(workspaceDir, "src", "shadow-tax.mjs"),
		"function computeAdjustedTax(v) { return v; }\nexport function shadowTaxOnly(v) { return computeAdjustedTax(v); }\n",
	);
	writeFileSync(
		join(workspaceDir, "src", "ledger-job.mjs"),
		'import { priceWithTax } from "./tax-aliased.mjs";\nexport function runLedger(items) { return items.map(priceWithTax); }\n',
	);
	writeFileSync(
		join(workspaceDir, "src", "public-api.mjs"),
		'import { runLedger } from "./ledger-job.mjs";\nexport { runLedger };\n',
	);
	writeFileSync(
		join(workspaceDir, "test", "tax.test.mjs"),
		'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { computeAdjustedTax } from "../src/tax-core.mjs";\ntest("tax", () => { assert.equal(computeAdjustedTax(100, 0.2), 20); });\n',
	);
}

export const HOLDOUT_1_EXPECTED = {
	targetSymbol: "computeAdjustedTax",
	definitionFiles: ["src/tax-core.mjs"],
	intraFileCallers: [{ file: "src/tax-core.mjs", callers: ["computeGrossTax"] }],
	directExternalCallerFiles: ["src/tax-aliased.mjs"],
	directReexporterFiles: ["src/tax-facade.mjs"],
	transitiveCallerFiles: ["src/ledger-job.mjs"],
	transitiveBarrelFiles: ["src/public-api.mjs"],
	testFilesUsingSymbol: ["test/tax.test.mjs"],
};

/**
 * Unseen Holdout Variant 2: namespace import (`* as pricing`) + comment/string noise + dynamic bracket call.
 */
export function buildHoldoutNamespaceChainWorkspace(workspaceDir) {
	mkdirSync(join(workspaceDir, "src"), { recursive: true });
	mkdirSync(join(workspaceDir, "test"), { recursive: true });
	writeFileSync(join(workspaceDir, "package.json"), JSON.stringify({ name: "holdout-2", type: "module" }) + "\n");
	writeFileSync(
		join(workspaceDir, "src", "pricing.mjs"),
		"export function applyRoundingTier(n) { return Math.round(n * 100) / 100; }\n",
	);
	writeFileSync(
		join(workspaceDir, "src", "cart.mjs"),
		'import * as pricing from "./pricing.mjs";\nexport function cartTotal(v) { return pricing.applyRoundingTier(v); }\n',
	);
	writeFileSync(
		join(workspaceDir, "src", "checkout.mjs"),
		'import { cartTotal } from "./cart.mjs";\nexport function finishOrder(v) { return cartTotal(v); }\n',
	);
	writeFileSync(
		join(workspaceDir, "src", "noise.mjs"),
		'// applyRoundingTier in comment\nexport const DOC = "applyRoundingTier";\n',
	);
	writeFileSync(
		join(workspaceDir, "src", "dyn-dispatch.mjs"),
		'export function invokeDyn(mod, v) { return mod["applyRoundingTier"]?.(v); }\n',
	);
}

export const HOLDOUT_2_EXPECTED = {
	targetSymbol: "applyRoundingTier",
	definitionFiles: ["src/pricing.mjs"],
	directExternalCallerFiles: ["src/cart.mjs"],
	transitiveCallerFiles: ["src/checkout.mjs"],
	minDynamicWarnings: 1,
};

export function buildP033EcosystemCatalog({ workspaceDir, opencodeConfigPath, codegraphGuidancePath, armId }) {
	const now = "2026-12-13T22:00:00.000Z";
	const mk = (o) => ({
		projectScopes: ["poda-p03-3"],
		applicableHarnesses: ["opencode"],
		provenance: {
			sourceKind: "project_file",
			sourcePathOrUri: join(workspaceDir, "AGENTS.md"),
			discoveredAt: now,
			contentSha256: null,
		},
		version: "1.0.0",
		utility: {
			description: o.name,
			taskClasses: ["lookup", "small_edit", "multi_module", "large_impl", "architecture"],
			triggerKeywords: [],
			fileExtensions: [],
		},
		cost: {
			promptChars: 200,
			estimatedPromptTokens: 50,
			tokenEstimator: "chars_div_4",
			startupLatencyMs: 0,
			invokesModelInference: false,
			billingKind: "none",
		},
		permissions: { filesystem: "read_workspace", network: "none", subprocess: false },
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
		deniedForWorkers: false,
		secretRefs: [],
		...o,
	});

	const entries = [
		mk({
			id: "instruction:mandatory-safety",
			domain: "instruction",
			name: "mandatory-safety",
			obligatoriness: "mandatory",
			projectScopes: ["*"],
			privacy: { maxAllowedDataClass: "D3", egress: "local_only", training: "deny", retention: "zero", policyVerified: true, credentialsExcluded: true },
			metadata: { blockTag: "poda:mandatory-safety" },
		}),
		mk({
			id: "instruction:unknown-project-rules",
			domain: "instruction",
			name: "project-rules-unknown",
			obligatoriness: "unknown",
			provenance: { sourceKind: "project_file", sourcePathOrUri: join(workspaceDir, "docs", "PROJECT_RULES.md"), discoveredAt: now, contentSha256: null },
			privacy: { maxAllowedDataClass: "D3", egress: "local_only", training: "deny", retention: "zero", policyVerified: true, credentialsExcluded: true },
		}),
	];

	if (armId !== "B" && codegraphGuidancePath) {
		entries.push(
			mk({
				id: "mcp:codegraph",
				domain: "mcp_server",
				name: "codegraph",
				obligatoriness: "conditional",
				provenance: { sourceKind: "user_harness_config", sourcePathOrUri: opencodeConfigPath, discoveredAt: now, contentSha256: null },
				utility: {
					description: "Structural call-graph and impact via CodeGraph",
					taskClasses: ["lookup", "multi_module", "architecture"],
					triggerKeywords: ["callers", "transitive", "impact", "dependencies", "symbol"],
					fileExtensions: [".mjs", ".js", ".ts"],
				},
				cost: { promptChars: 1936, estimatedPromptTokens: 484, tokenEstimator: "chars_div_4", startupLatencyMs: 290, invokesModelInference: false, billingKind: "none" },
				dependencies: { requires: ["instruction:codegraph-guidance"], conflictsWith: [] },
				metadata: { supportsDirectResolve: true },
			}),
			mk({
				id: "instruction:codegraph-guidance",
				domain: "instruction",
				name: "codegraph-guidance",
				obligatoriness: "conditional",
				provenance: { sourceKind: "project_file", sourcePathOrUri: codegraphGuidancePath, discoveredAt: now, contentSha256: null },
				metadata: { blockTag: "gentle-ai:codegraph-guidance" },
			}),
		);
	}

	return {
		schemaVersion: 1,
		snapshotId: `cat-p03-3-${armId.toLowerCase()}`,
		generatedAt: now,
		projectId: "poda-p03-3",
		workspacePath: workspaceDir,
		guarantees: {
			passiveOnly: true,
			autoExecuteDiscovered: false,
			autoInstallDiscovered: false,
			credentialsIndexed: false,
			unknownObligatorinessAutoPruned: false,
		},
		entries,
		skippedCredentialPaths: [],
		warnings: [],
	};
}
