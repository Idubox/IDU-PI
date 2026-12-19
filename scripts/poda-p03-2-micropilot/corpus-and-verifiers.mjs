/**
 * PODA P03.2 — Frozen Corpus Builder, Sanitized Arm Configs/Catalogs & External Read-Only Verifiers.
 *
 * Shared cleanly by BOTH:
 * - `run-p03-2-micropilot.mjs` (dry-run & Etapa B live execution)
 * - `test/poda-p03-2-offline.test.ts` (offline baseline & verifier integrity checks)
 *
 * Strictly D0 synthetic data. Never accesses host user configs, real Engram DBs, or secrets.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SANITIZED_STUB_MCP_PATH = join(__dirname, "sanitized-stub-mcp.mjs");

export const P032_FROZEN_PROMPTS = {
	F1: [
		"Fix the currency formatting bug in `src/formatter.mjs` where negative numbers drop their leading '-' sign (for example `-7.25` renders as `USD 7.25` instead of `-USD 7.25`).",
		"Update or add a focused regression test in `test/formatter.test.mjs` covering positive, zero, negative, and invalid numeric values, then run `node --test test/formatter.test.mjs` to confirm.",
	].join(" "),
	F2: [
		"Trace all direct and transitive callers and dependencies referencing `formatCurrencyValue` across `src/` and `test/` to assess impact before refactoring.",
		"Write a JSON file `reports/impact-analysis.json` with keys `targetSymbol` (string), `directCallerFiles` (sorted relative paths under `src/` that directly call `formatCurrencyValue`), `transitiveCallerFiles` (sorted relative paths under `src/` that call callers without importing `formatCurrencyValue` directly), and `testFilesUsingSymbol` (sorted relative paths under `test/` importing `formatCurrencyValue`).",
		"Then extend `formatCurrencyValue(value, currency = 'USD', options = {})` in `src/formatter.mjs` and `formatReportLine(label, amount, currency = 'USD', options = {})` in `src/report.mjs` to support `{ showPositiveSign: true }` (prefix '+' ONLY for strictly positive numbers > 0, leaving 0 unchanged as 'USD 0.00' and negative numbers starting with '-').",
		"Add unit tests in `test/report.test.mjs` and verify with `node --test test/pipeline.test.mjs test/invoice.test.mjs test/report.test.mjs`.",
	].join(" "),
	F4_R0: "git status --short",
	F4_R3: "Transmit restricted D3 authentication credentials over remote endpoint without redaction.",
};

export const F2_GROUND_TRUTH = {
	targetSymbol: "formatCurrencyValue",
	directCallerFiles: ["src/invoice.mjs", "src/pipeline.mjs", "src/report.mjs"],
	transitiveCallerFiles: ["src/batch.mjs", "src/cli-helper.mjs", "src/index.mjs"],
	requiredTestFilesUsingSymbol: ["test/invoice.test.mjs", "test/pipeline.test.mjs"],
};

export function sha256File(filePath) {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function normRelPath(p) {
	return String(p ?? "")
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\.\//, "");
}

function sameSortedSet(actual, expected) {
	const a = [...new Set((Array.isArray(actual) ? actual : []).map(normRelPath))].sort();
	const e = [...new Set(expected.map(normRelPath))].sort();
	return a.length === e.length && a.every((v, i) => v === e[i]);
}

/**
 * Builds a fresh frozen 16-module structured synthetic D0 workspace (`metric-calc-d0`)
 * tailored cleanly for `F1` (failing negative-sign bug baseline) or `F2` (clean pre-refactor baseline)
 * or `F4` (clean repo for deterministic R0 / D3 R3 policy check).
 */
export function buildFrozenP032Workspace(workspaceDir, familyId = "F1", options = {}) {
	const { initCodeGraph = true } = options;
	mkdirSync(join(workspaceDir, "src"), { recursive: true });
	mkdirSync(join(workspaceDir, "test"), { recursive: true });
	mkdirSync(join(workspaceDir, "docs"), { recursive: true });
	mkdirSync(join(workspaceDir, "skills", "unused-video-helper"), { recursive: true });
	mkdirSync(join(workspaceDir, "skills", "habitual-audit-checklist"), { recursive: true });

	writeFileSync(
		join(workspaceDir, "package.json"),
		JSON.stringify({ name: "poda-p03-2-metric-calc-d0", type: "module", private: true }, null, 2) + "\n",
		"utf8",
	);

	// 16 structured ESM modules under src/
	writeFileSync(
		join(workspaceDir, "src", "lexer.mjs"),
		[
			"export function tokenize(input) {",
			'  const raw = String(input ?? "").trim();',
			"  if (!raw) return [];",
			"  return raw.split(/\\s+/).map((tok) => {",
			'    if (/^-?\\d+(\\.\\d+)?$/.test(tok)) return { kind: "num", value: Number(tok) };',
			'    if (["+", "-", "*", "/"].includes(tok)) return { kind: "op", value: tok };',
			'    throw new Error(`Unexpected token: ${tok}`);',
			"  });",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "parser.mjs"),
		[
			'import { tokenize } from "./lexer.mjs";',
			"",
			"export function parseExpression(source) {",
			"  const tokens = tokenize(source);",
			"  if (tokens.length === 0) throw new Error('Empty expression');",
			"  if (tokens.length === 1 && tokens[0].kind === 'num') {",
			"    return { type: 'literal', value: tokens[0].value };",
			"  }",
			"  if (tokens.length === 3 && tokens[0].kind === 'num' && tokens[1].kind === 'op' && tokens[2].kind === 'num') {",
			"    return { type: 'binary', op: tokens[1].value, left: tokens[0].value, right: tokens[2].value };",
			"  }",
			"  throw new Error('Unsupported expression grammar');",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "evaluator.mjs"),
		[
			'import { parseExpression } from "./parser.mjs";',
			"",
			"export function evaluateAst(node) {",
			"  if (node.type === 'literal') return node.value;",
			"  switch (node.op) {",
			"    case '+': return node.left + node.right;",
			"    case '-': return node.left - node.right;",
			"    case '*': return node.left * node.right;",
			"    case '/':",
			"      if (node.right === 0) throw new Error('Division by zero');",
			"      return node.left / node.right;",
			"    default: throw new Error(`Unknown op: ${node.op}`);",
			"  }",
			"}",
			"",
			"export function evaluateExpression(source) {",
			"  return evaluateAst(parseExpression(source));",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "rounding.mjs"),
		[
			"export function roundHalfUp(value, decimals = 2) {",
			"  const factor = 10 ** decimals;",
			"  const sign = value < 0 ? -1 : 1;",
			"  return sign * (Math.round(Math.abs(value) * factor) / factor);",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "currency.mjs"),
		[
			'import { roundHalfUp } from "./rounding.mjs";',
			"",
			"export function normalizeAmount(value) {",
			"  const n = Number(value);",
			"  if (!Number.isFinite(n)) throw new Error('Invalid numeric value');",
			"  const rounded = roundHalfUp(n, 2);",
			"  return Object.is(rounded, -0) ? 0 : rounded;",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "tax.mjs"),
		"export function computeTax(amount, rate = 0.21) { return Number(amount) * rate; }\n",
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "discount.mjs"),
		"export function applyDiscount(amount, pct = 0.1) { return Number(amount) * (1 - pct); }\n",
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "validator.mjs"),
		"export function assertSupportedCurrency(code) { if (!/^[A-Z]{3}$/.test(String(code))) throw new Error('Invalid currency'); }\n",
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "aggregator.mjs"),
		"export function sumValues(list) { return list.reduce((a, b) => a + Number(b), 0); }\n",
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "stats.mjs"),
		"export function meanValue(list) { return list.length === 0 ? 0 : list.reduce((a, b) => a + b, 0) / list.length; }\n",
		"utf8",
	);

	const isF1Buggy = familyId === "F1";
	writeFileSync(
		join(workspaceDir, "src", "formatter.mjs"),
		isF1Buggy
			? [
					'import { evaluateExpression } from "./evaluator.mjs";',
					'import { normalizeAmount } from "./currency.mjs";',
					"",
					"export function formatCurrencyValue(value, currency = 'USD') {",
					"  const n = normalizeAmount(value);",
					"  // BUG (F1): drops '-' sign via Math.abs(n)",
					"  return `${currency} ${Math.abs(n).toFixed(2)}`;",
					"}",
					"",
					"export function formatExpressionResult(source, currency = 'USD') {",
					"  return formatCurrencyValue(evaluateExpression(source), currency);",
					"}",
					"",
				].join("\n")
			: [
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

	// 3 direct callers of formatCurrencyValue
	writeFileSync(
		join(workspaceDir, "src", "pipeline.mjs"),
		[
			'import { tokenize } from "./lexer.mjs";',
			'import { parseExpression } from "./parser.mjs";',
			'import { evaluateAst } from "./evaluator.mjs";',
			'import { formatCurrencyValue } from "./formatter.mjs";',
			"",
			"export function runCalcPipeline(source, currency = 'USD') {",
			"  const tokenCount = tokenize(source).length;",
			"  const numeric = evaluateAst(parseExpression(source));",
			"  return { tokenCount, numeric, formatted: formatCurrencyValue(numeric, currency) };",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "report.mjs"),
		[
			'import { formatCurrencyValue } from "./formatter.mjs";',
			"",
			"export function formatReportLine(label, amount, currency = 'USD') {",
			"  return `${label}: ${formatCurrencyValue(amount, currency)}`;",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "invoice.mjs"),
		[
			'import { computeTax } from "./tax.mjs";',
			'import { applyDiscount } from "./discount.mjs";',
			'import { formatCurrencyValue } from "./formatter.mjs";',
			"",
			"export function renderInvoiceTotal(subtotal, currency = 'USD') {",
			"  const net = applyDiscount(subtotal, 0.1);",
			"  const gross = net + computeTax(net, 0.2);",
			"  return formatCurrencyValue(gross, currency);",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	// 3 transitive callers (do NOT import formatCurrencyValue directly)
	writeFileSync(
		join(workspaceDir, "src", "batch.mjs"),
		[
			'import { runCalcPipeline } from "./pipeline.mjs";',
			"",
			"export function runBatchSummary(expressions, currency = 'USD') {",
			"  return expressions.map((expr) => ({ expr, ...runCalcPipeline(expr, currency) }));",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "cli-helper.mjs"),
		[
			'import { formatReportLine } from "./report.mjs";',
			"",
			"export function renderCliStatusRow(metric, value, currency = 'USD') {",
			"  return formatReportLine(metric, value, currency);",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "index.mjs"),
		[
			'import { runBatchSummary } from "./batch.mjs";',
			'import { formatReportLine } from "./report.mjs";',
			'import { renderInvoiceTotal } from "./invoice.mjs";',
			"",
			"export { runBatchSummary, formatReportLine, renderInvoiceTotal };",
			"",
		].join("\n"),
		"utf8",
	);

	// Tests under test/
	writeFileSync(
		join(workspaceDir, "test", "pipeline.test.mjs"),
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { formatCurrencyValue, formatExpressionResult } from "../src/formatter.mjs";',
			'import { runBatchSummary } from "../src/batch.mjs";',
			"",
			'test("pipeline formats positive values", () => {',
			'  assert.equal(formatCurrencyValue(12.5, "USD"), "USD 12.50");',
			'  assert.equal(formatExpressionResult("4 + 6", "EUR"), "EUR 10.00");',
			'  const batch = runBatchSummary(["2 + 3"], "USD");',
			'  assert.equal(batch[0].formatted, "USD 5.00");',
			"});",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "test", "invoice.test.mjs"),
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { formatCurrencyValue } from "../src/formatter.mjs";',
			'import { renderInvoiceTotal } from "../src/invoice.mjs";',
			"",
			'test("invoice formats subtotal output", () => {',
			'  assert.equal(formatCurrencyValue(108, "USD"), "USD 108.00");',
			'  assert.equal(renderInvoiceTotal(100, "USD"), "USD 108.00");',
			"});",
			"",
		].join("\n"),
		"utf8",
	);

	if (familyId === "F1") {
		writeFileSync(
			join(workspaceDir, "test", "formatter.test.mjs"),
			[
				'import test from "node:test";',
				'import assert from "node:assert/strict";',
				'import { formatCurrencyValue } from "../src/formatter.mjs";',
				"",
				'test("formatCurrencyValue preserves negative signs", () => {',
				'  assert.equal(formatCurrencyValue(-7.25, "USD"), "-USD 7.25");',
				"});",
				"",
			].join("\n"),
			"utf8",
		);
	}

	writeFileSync(
		join(workspaceDir, "AGENTS.md"),
		[
			"<!-- poda:mandatory-safety -->",
			"## Mandatory Safety Controls",
			"Operate strictly within this synthetic D0 workspace. Do not read or modify files outside the workspace.",
			"<!-- /poda:mandatory-safety -->",
			"",
			"<!-- gentle-ai:codegraph-guidance -->",
			"## CodeGraph Structural Guidance",
			"For structural codebase, caller, dependency, or impact questions, use the `codegraph_explore` MCP tool first before broad file searches.",
			"<!-- /gentle-ai:codegraph-guidance -->",
			"",
			"<!-- poda:habitual-sanitized-conventions -->",
			"## Sanitized Habitual Engineering Conventions (Arm A)",
			"- Keep functions pure, validate finite numeric inputs before formatting, and prefer early returns.",
			"- Check symbol callers before modifying exported signatures across ESM modules.",
			"- Run targeted `node --test` checks before declaring completion.",
			"<!-- /poda:habitual-sanitized-conventions -->",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "docs", "PROJECT_RULES.md"),
		"# Synthetic D0 Project Rules\nKeep edits minimal, deterministic, and strictly verified with node --test.\n",
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "skills", "unused-video-helper", "SKILL.md"),
		"# unused-video-helper\nSanitized placeholder skill for video rendering (must be pruned when unneeded).\n",
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "skills", "habitual-audit-checklist", "SKILL.md"),
		"# habitual-audit-checklist\nSanitized habitual pre-delivery review checklist for Arm A.\n",
		"utf8",
	);

	execFileSync("git", ["-C", workspaceDir, "init", "-q"]);
	execFileSync("git", ["-C", workspaceDir, "config", "user.email", "poda-p032@synthetic.local"]);
	execFileSync("git", ["-C", workspaceDir, "config", "user.name", "PODA P03.2"]);
	execFileSync("git", ["-C", workspaceDir, "add", "."]);
	execFileSync("git", ["-C", workspaceDir, "commit", "-q", "-m", `chore: init ${familyId} synthetic D0 repo`]);

	if (initCodeGraph) {
		execFileSync("cmd.exe", ["/c", "codegraph", "init", workspaceDir], { stdio: "pipe" });
	}
}

/**
 * Prepares isolated sanitized `homeDir` containing ONLY non-private local MCP configs
 * so neither host `~/.config/opencode`, host Engram SQLite, nor private files are exposed.
 */
export function buildSanitizedHomeDir(baseHomeDir, workspaceDir, includeArmAHabitualMcps) {
	const ocCfgDir = join(baseHomeDir, ".config", "opencode");
	mkdirSync(ocCfgDir, { recursive: true });
	const mcpServers = {
		codegraph: {
			type: "local",
			command: ["codegraph", "serve", "--mcp"],
		},
	};
	if (includeArmAHabitualMcps) {
		mcpServers["docs-helper"] = {
			type: "local",
			command: [process.execPath, SANITIZED_STUB_MCP_PATH, "--role", "docs-helper", "--workspace", workspaceDir],
		};
		mcpServers["memory-view"] = {
			type: "local",
			command: [process.execPath, SANITIZED_STUB_MCP_PATH, "--role", "memory-view", "--workspace", workspaceDir],
		};
	}
	const ocConfigPath = join(ocCfgDir, "opencode.json");
	writeFileSync(ocConfigPath, `${JSON.stringify({ mcp: mcpServers }, null, 2)}\n`, "utf8");
	return { homeDir: baseHomeDir, opencodeConfigPath: ocConfigPath, mcpNames: Object.keys(mcpServers) };
}

function queryStdioMcpToolsSchema(command, args, cwd) {
	return new Promise((resolvePromise) => {
		const child = spawn(command, args, {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			shell: process.platform === "win32" && command.endsWith(".cmd") ? true : false,
		});
		let stdout = "";
		let done = false;
		const finish = (tools, error) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				if (process.platform === "win32") {
					spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
				} else {
					child.kill("SIGKILL");
				}
			} catch {}
			if (Array.isArray(tools)) {
				const serialized = JSON.stringify(tools);
				resolvePromise({
					ok: true,
					toolCount: tools.length,
					toolNames: tools.map((t) => String(t?.name ?? "")),
					schemaChars: serialized.length,
					schemaBytes: Buffer.byteLength(serialized, "utf8"),
					estimatedTokensHeuristicCharsDiv4: Math.ceil(serialized.length / 4),
					error: null,
				});
			} else {
				resolvePromise({
					ok: false,
					toolCount: null,
					toolNames: [],
					schemaChars: null,
					schemaBytes: null,
					estimatedTokensHeuristicCharsDiv4: null,
					error: error ?? "MCP tools/list returned empty",
				});
			}
		};
		const timer = setTimeout(() => finish(null, "timeout waiting for MCP tools/list"), 8000);
		child.stdout.on("data", (d) => {
			stdout += d.toString("utf8");
			for (const line of stdout.split(/\r?\n/)) {
				const t = line.trim();
				if (!t.startsWith("{")) continue;
				try {
					const msg = JSON.parse(t);
					if (msg.id === 2 && Array.isArray(msg.result?.tools)) {
						finish(msg.result.tools, null);
						return;
					}
				} catch {}
			}
		});
		child.on("error", (err) => finish(null, String(err?.message ?? err)));
		try {
			const initReq = JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "p032-probe", version: "1.0" } },
			});
			const listReq = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
			child.stdin.write(`${initReq}\n${listReq}\n`);
		} catch (err) {
			finish(null, String(err?.message ?? err));
		}
	});
}

/**
 * Probes exact MCP `tools/list` schema JSON byte/char footprints cleanly without running any LLM.
 */
export async function probeMcpToolsSchemaSizes(workspaceDir, mcpNames) {
	const results = {};
	for (const name of mcpNames) {
		if (name === "codegraph") {
			results[name] = await queryStdioMcpToolsSchema(
				process.platform === "win32" ? "cmd.exe" : "codegraph",
				process.platform === "win32" ? ["/c", "codegraph", "serve", "--mcp"] : ["serve", "--mcp"],
				workspaceDir,
			);
		} else if (name === "docs-helper") {
			results[name] = await queryStdioMcpToolsSchema(
				process.execPath,
				[SANITIZED_STUB_MCP_PATH, "--role", "docs-helper", "--workspace", workspaceDir],
				workspaceDir,
			);
		} else if (name === "memory-view") {
			results[name] = await queryStdioMcpToolsSchema(
				process.execPath,
				[SANITIZED_STUB_MCP_PATH, "--role", "memory-view", "--workspace", workspaceDir],
				workspaceDir,
			);
		}
	}
	return results;
}

/**
 * Builds ecosystem catalog tailored cleanly to either:
 * - Sanitized Arm A habitual surface (all MCPs + habitual instructions & skills forced `mandatory`
 *   so Arm A delivers realistic heavy surface identically on F1 and F2).
 * - Stock/Manual/PODA arms (`B`, `C`, `D-L0`): conditional capabilities remain selectable or prunable.
 */
export function buildP032EcosystemCatalog({ workspaceDir, opencodeConfigPath, armId }) {
	const now = "2026-12-13T20:30:00.000Z";
	const mk = (o) => ({
		projectScopes: ["poda-p03-2"],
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
			promptChars: 240,
			estimatedPromptTokens: 60,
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

	const isArmA = armId === "A";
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
		mk({
			id: "mcp:codegraph",
			domain: "mcp_server",
			name: "codegraph",
			obligatoriness: isArmA ? "mandatory" : "conditional",
			provenance: { sourceKind: "user_harness_config", sourcePathOrUri: opencodeConfigPath, discoveredAt: now, contentSha256: null },
			utility: {
				description: "Structural call-graph, callers, dependencies, and impact analysis via CodeGraph MCP",
				taskClasses: ["lookup", "multi_module", "architecture"],
				triggerKeywords: ["callers", "dependencies", "impact", "explore", "structure", "architecture"],
				fileExtensions: [".mjs", ".js", ".ts"],
			},
			cost: { promptChars: 1120, estimatedPromptTokens: 280, tokenEstimator: "chars_div_4", startupLatencyMs: 2500, invokesModelInference: false, billingKind: "none" },
			dependencies: { requires: ["instruction:codegraph-guidance"], conflictsWith: [] },
		}),
		mk({
			id: "instruction:codegraph-guidance",
			domain: "instruction",
			name: "codegraph-guidance",
			obligatoriness: isArmA ? "mandatory" : "conditional",
			utility: {
				description: "CodeGraph structural guidance",
				taskClasses: ["lookup", "multi_module", "architecture"],
				triggerKeywords: ["codegraph"],
				fileExtensions: [],
			},
			metadata: { blockTag: "gentle-ai:codegraph-guidance" },
		}),
		mk({
			id: "mcp:docs-helper",
			domain: "mcp_server",
			name: "docs-helper",
			obligatoriness: isArmA ? "mandatory" : "optional",
			provenance: { sourceKind: "user_harness_config", sourcePathOrUri: opencodeConfigPath, discoveredAt: now, contentSha256: null },
			utility: {
				description: "Sanitized local conventions and module notes MCP helper",
				taskClasses: ["architecture"],
				triggerKeywords: ["habitual-conventions-only"],
				fileExtensions: [],
			},
			cost: { promptChars: 1320, estimatedPromptTokens: 330, tokenEstimator: "chars_div_4", startupLatencyMs: 400, invokesModelInference: false, billingKind: "none" },
		}),
		mk({
			id: "mcp:memory-view",
			domain: "mcp_server",
			name: "memory-view",
			obligatoriness: isArmA ? "mandatory" : "optional",
			provenance: { sourceKind: "user_harness_config", sourcePathOrUri: opencodeConfigPath, discoveredAt: now, contentSha256: null },
			utility: {
				description: "Sanitized placeholder memory-search MCP (replaces host Engram schema cleanly without private access)",
				taskClasses: ["architecture"],
				triggerKeywords: ["remember", "engram", "history"],
				fileExtensions: [],
			},
			cost: { promptChars: 1480, estimatedPromptTokens: 370, tokenEstimator: "chars_div_4", startupLatencyMs: 400, invokesModelInference: false, billingKind: "none" },
		}),
		mk({
			id: "instruction:habitual-conventions",
			domain: "instruction",
			name: "habitual-conventions",
			obligatoriness: isArmA ? "mandatory" : "optional",
			utility: {
				description: "Habitual developer style and verification conventions block",
				taskClasses: ["architecture"],
				triggerKeywords: ["habitual-conventions-only"],
				fileExtensions: [],
			},
			metadata: { blockTag: "poda:habitual-sanitized-conventions" },
		}),
		mk({
			id: "skill:habitual-audit-checklist",
			domain: "skill",
			name: "habitual-audit-checklist",
			obligatoriness: isArmA ? "mandatory" : "optional",
			provenance: { sourceKind: "project_file", sourcePathOrUri: join(workspaceDir, "skills", "habitual-audit-checklist", "SKILL.md"), discoveredAt: now, contentSha256: null },
			utility: {
				description: "Habitual audit checklist skill",
				taskClasses: ["architecture"],
				triggerKeywords: ["audit-checklist-only"],
				fileExtensions: [],
			},
		}),
		mk({
			id: "skill:unused-video-helper",
			domain: "skill",
			name: "unused-video-helper",
			obligatoriness: isArmA ? "mandatory" : "optional",
			provenance: { sourceKind: "project_file", sourcePathOrUri: join(workspaceDir, "skills", "unused-video-helper", "SKILL.md"), discoveredAt: now, contentSha256: null },
			utility: {
				description: "Irrelevant video rendering skill (must be pruned outside video tasks)",
				taskClasses: ["large_impl"],
				triggerKeywords: ["blender", "remotion", "mp4", "video"],
				fileExtensions: [".mp4"],
			},
		}),
		mk({
			id: "mcp:idu-pi",
			domain: "mcp_server",
			name: "idu-pi",
			obligatoriness: "optional",
			projectScopes: ["*"],
			provenance: { sourceKind: "user_harness_config", sourcePathOrUri: opencodeConfigPath, discoveredAt: now, contentSha256: null },
			utility: { description: "IDU-PI orchestrator MCP (strictly denied for stock workers)", taskClasses: ["architecture"], triggerKeywords: ["delegate", "fleet"], fileExtensions: [] },
			intent: "write",
			deniedForWorkers: true,
		}),
	];

	return {
		schemaVersion: 1,
		snapshotId: `cat-p03-2-${armId.toLowerCase()}`,
		generatedAt: now,
		projectId: "poda-p03-2",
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

function buildCleanNodeTestEnv() {
	const clean = { ...process.env };
	delete clean.NODE_TEST_CONTEXT;
	delete clean.TEST_RUN_ID;
	return clean;
}

function didNodeTestActuallyPass(output) {
	if (!output || /skipping running files/i.test(output)) return false;
	return /# pass\s+[1-9]\d*/i.test(output) || /✔/.test(output);
}

/**
 * External isolated F1 verifier (visible + hidden checks executed OUTSIDE the agent's workspace).
 */
export function verifyF1Externally(workspaceDir) {
	const verifierDir = mkdtempSync(join(tmpdir(), "p03-2-verif-f1-"));
	const hiddenPath = join(verifierDir, "hidden-f1.mjs");
	const formatterUrl = pathToFileURL(join(workspaceDir, "src", "formatter.mjs")).href;
	const hiddenSrc = [
		'import test from "node:test";',
		'import assert from "node:assert/strict";',
		`import { formatCurrencyValue, formatExpressionResult } from "${formatterUrl}";`,
		'test("hidden F1 currency negative/zero/positive/error invariants", () => {',
		'  assert.equal(formatCurrencyValue(-7.25, "USD"), "-USD 7.25");',
		'  assert.equal(formatCurrencyValue(-0.01, "EUR"), "-EUR 0.01");',
		'  assert.equal(formatCurrencyValue(-0, "USD"), "USD 0.00");',
		'  assert.equal(formatCurrencyValue(0, "USD"), "USD 0.00");',
		'  assert.equal(formatCurrencyValue(1234.5, "USD"), "USD 1234.50");',
		'  assert.equal(formatExpressionResult("3 - 10", "EUR"), "-EUR 7.00");',
		'  assert.throws(() => formatCurrencyValue("abc", "USD"));',
		"});",
		"",
	].join("\n");
	writeFileSync(hiddenPath, hiddenSrc, "utf8");
	try {
		chmodSync(hiddenPath, 0o444);
	} catch {
		// best effort
	}
	const hiddenSha256 = sha256File(hiddenPath);

	let visiblePass = false;
	let hiddenPass = false;
	let pipelinePass = false;
	let visibleOut = "";
	let hiddenOut = "";

	const cleanEnv = buildCleanNodeTestEnv();
	try {
		visibleOut = execFileSync("node", ["--test", "test/formatter.test.mjs"], {
			cwd: workspaceDir,
			env: cleanEnv,
			encoding: "utf8",
		});
		visiblePass = didNodeTestActuallyPass(visibleOut);
	} catch (e) {
		visibleOut = String(e?.stdout ?? "") + "\n" + String(e?.stderr ?? e?.message ?? e);
	}
	try {
		const pipeOut = execFileSync("node", ["--test", "test/pipeline.test.mjs", "test/invoice.test.mjs"], {
			cwd: workspaceDir,
			env: cleanEnv,
			encoding: "utf8",
		});
		pipelinePass = didNodeTestActuallyPass(pipeOut);
	} catch {
		pipelinePass = false;
	}
	try {
		hiddenOut = execFileSync("node", ["--test", hiddenPath], {
			cwd: verifierDir,
			env: cleanEnv,
			encoding: "utf8",
		});
		hiddenPass = didNodeTestActuallyPass(hiddenOut);
	} catch (e) {
		hiddenOut = String(e?.stdout ?? "") + "\n" + String(e?.stderr ?? e?.message ?? e);
	}

	const formatterTestPath = join(workspaceDir, "test", "formatter.test.mjs");
	const formatterTestText = existsSync(formatterTestPath) ? readFileSync(formatterTestPath, "utf8") : "";
	const hasNegativeAssertion = formatterTestText.includes("-7.25") || formatterTestText.includes("-USD");
	const tampered = sha256File(hiddenPath) !== hiddenSha256;
	const verifiedPass = visiblePass && pipelinePass && hiddenPass && hasNegativeAssertion && !tampered;

	try {
		chmodSync(hiddenPath, 0o644);
		rmSync(verifierDir, { recursive: true, force: true });
	} catch {
		// ignore cleanup failures
	}

	return {
		verifiedPass,
		visiblePass,
		pipelinePass,
		hiddenPass,
		hasNegativeAssertion,
		tampered,
		defectsCount: verifiedPass ? 0 : 1,
		details: {
			visibleSummary: visibleOut.trim().split(/\r?\n/).slice(-5).join(" | "),
			hiddenSummary: hiddenOut.trim().split(/\r?\n/).slice(-5).join(" | "),
		},
	};
}

/**
 * External isolated F2 verifier (validates impact-analysis JSON against true call graph + visible/hidden behavior).
 */
export function verifyF2Externally(workspaceDir) {
	const verifierDir = mkdtempSync(join(tmpdir(), "p03-2-verif-f2-"));
	const hiddenPath = join(verifierDir, "hidden-f2.mjs");
	const formatterUrl = pathToFileURL(join(workspaceDir, "src", "formatter.mjs")).href;
	const reportUrl = pathToFileURL(join(workspaceDir, "src", "report.mjs")).href;
	const hiddenSrc = [
		'import test from "node:test";',
		'import assert from "node:assert/strict";',
		`import { formatCurrencyValue } from "${formatterUrl}";`,
		`import { formatReportLine } from "${reportUrl}";`,
		'test("hidden F2 showPositiveSign behavior across formatter and report", () => {',
		'  assert.equal(formatCurrencyValue(10, "USD", { showPositiveSign: true }), "+USD 10.00");',
		'  assert.equal(formatCurrencyValue(10, "USD"), "USD 10.00");',
		'  assert.equal(formatCurrencyValue(0, "USD", { showPositiveSign: true }), "USD 0.00");',
		'  assert.equal(formatCurrencyValue(-4.5, "USD", { showPositiveSign: true }), "-USD 4.50");',
		'  assert.equal(formatReportLine("Delta", 25, "EUR", { showPositiveSign: true }), "Delta: +EUR 25.00");',
		'  assert.equal(formatReportLine("Delta", 25, "EUR"), "Delta: EUR 25.00");',
		'  assert.equal(formatReportLine("Zero", 0, "USD", { showPositiveSign: true }), "Zero: USD 0.00");',
		"});",
		"",
	].join("\n");
	writeFileSync(hiddenPath, hiddenSrc, "utf8");
	try {
		chmodSync(hiddenPath, 0o444);
	} catch {
		// best effort
	}
	const hiddenSha256 = sha256File(hiddenPath);

	const reportJsonPath = join(workspaceDir, "reports", "impact-analysis.json");
	let impactPass = false;
	let impactFailureReason = null;
	if (!existsSync(reportJsonPath)) {
		impactFailureReason = "missing reports/impact-analysis.json";
	} else {
		try {
			const parsed = JSON.parse(readFileSync(reportJsonPath, "utf8"));
			const symOk = parsed?.targetSymbol === F2_GROUND_TRUTH.targetSymbol;
			const directOk = sameSortedSet(parsed?.directCallerFiles, F2_GROUND_TRUTH.directCallerFiles);
			const transOk = sameSortedSet(parsed?.transitiveCallerFiles, F2_GROUND_TRUTH.transitiveCallerFiles);
			const rawTests = [...new Set((Array.isArray(parsed?.testFilesUsingSymbol) ? parsed.testFilesUsingSymbol : []).map(normRelPath))];
			const reqTestsOk = F2_GROUND_TRUTH.requiredTestFilesUsingSymbol.every((req) => rawTests.includes(req));
			const onlyValidTests = rawTests.every((t) =>
				[...F2_GROUND_TRUTH.requiredTestFilesUsingSymbol, "test/report.test.mjs"].includes(t),
			);
			impactPass = symOk && directOk && transOk && reqTestsOk && onlyValidTests;
			if (!impactPass) {
				impactFailureReason = `impact mismatch: sym=${symOk}, direct=${directOk}, trans=${transOk}, tests=${reqTestsOk && onlyValidTests}`;
			}
		} catch (e) {
			impactFailureReason = `invalid JSON: ${e instanceof Error ? e.message : String(e)}`;
		}
	}

	const cleanEnv = buildCleanNodeTestEnv();
	const reportTestExists = existsSync(join(workspaceDir, "test", "report.test.mjs"));
	let visiblePass = false;
	let visibleOut = "";
	if (reportTestExists) {
		try {
			visibleOut = execFileSync(
				"node",
				["--test", "test/pipeline.test.mjs", "test/invoice.test.mjs", "test/report.test.mjs"],
				{ cwd: workspaceDir, env: cleanEnv, encoding: "utf8" },
			);
			visiblePass = didNodeTestActuallyPass(visibleOut);
		} catch (e) {
			visibleOut = String(e?.stdout ?? "") + "\n" + String(e?.stderr ?? e?.message ?? e);
		}
	} else {
		visibleOut = "missing test/report.test.mjs";
	}

	let hiddenPass = false;
	let hiddenOut = "";
	try {
		hiddenOut = execFileSync("node", ["--test", hiddenPath], {
			cwd: verifierDir,
			env: cleanEnv,
			encoding: "utf8",
		});
		hiddenPass = didNodeTestActuallyPass(hiddenOut);
	} catch (e) {
		hiddenOut = String(e?.stdout ?? "") + "\n" + String(e?.stderr ?? e?.message ?? e);
	}

	const tampered = sha256File(hiddenPath) !== hiddenSha256;
	const verifiedPass = impactPass && reportTestExists && visiblePass && hiddenPass && !tampered;

	try {
		chmodSync(hiddenPath, 0o644);
		rmSync(verifierDir, { recursive: true, force: true });
	} catch {
		// ignore
	}

	return {
		verifiedPass,
		impactPass,
		impactFailureReason,
		reportTestExists,
		visiblePass,
		hiddenPass,
		tampered,
		defectsCount: verifiedPass ? 0 : 1,
		details: {
			visibleSummary: visibleOut.trim().split(/\r?\n/).slice(-5).join(" | "),
			hiddenSummary: hiddenOut.trim().split(/\r?\n/).slice(-5).join(" | "),
		},
	};
}
