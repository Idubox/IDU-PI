/**
 * PODA P03.1-Live Dynamic-Backpack Canary Runner (Option B: OpenCode v2.5.1 Free).
 *
 * Demonstrates end-to-end pre-launch dynamic backpack selection & materialization
 * with ZERO manual tool forcing in prompts:
 *  - Task 1 (`small_edit`): simple formatting bug -> PODA selects minimal S0 backpack
 *    (0 external MCPs, 0 optional skills; mandatory + unknown instructions preserved).
 *  - Task 2 (`lookup` + report write): structural dependency & blast-radius exploration
 *    on a multi-module indexed synthetic D0 repo WITHOUT mentioning "codegraph" in the
 *    prompt -> PODA deterministically selects `mcp:codegraph` + `instruction:codegraph-guidance`
 *    pre-launch, evaluates session continuity honestly, compiles an isolated OpenCode capsule
 *    exposing ONLY `codegraph`, verifies functional output externally, and records
 *    PredictionRecord -> ExperienceRecord -> PredictionDeviationRecord.
 *
 * Hard invariants:
 *  - Strictly D0 synthetic repository outside `main` and the working tree.
 *  - Max 2 agent processes, US$0.00 monetary spend (reactive USD ceiling $0.05, not billing cap).
 *  - OpenCode quota honestly marked `unknown` (never coerced to 0; 0 Codex quota != 0 OpenCode quota).
 *  - Zero auto-retries, zero paid fallback, broker disabled, `idu_do` not required, no autonomous learning.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createDefaultControlPlaneAuthority } from "../../dist/src/idu-do.js";
import { DEFAULT_ADVISOR_POLICY } from "../../dist/src/routing-advisor.js";
import { PodaController } from "../../dist/src/poda/controller.js";
import {
	EXPLICIT_LIVE_AUTH_TOKEN,
	OpenCodeRealStockExecutorAdapter,
	getDefaultBudgetLedgerPath,
} from "../../dist/src/poda/real-executor.js";

function sha256File(filePath) {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeJson(filePath, obj) {
	writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i].startsWith("--") && i + 1 < argv.length) {
			out[argv[i].slice(2)] = argv[i + 1];
			i += 1;
		}
	}
	return out;
}

function buildSyntheticStructuredRepo(workspaceDir) {
	mkdirSync(join(workspaceDir, "src"), { recursive: true });
	mkdirSync(join(workspaceDir, "test"), { recursive: true });
	mkdirSync(join(workspaceDir, "docs"), { recursive: true });
	mkdirSync(join(workspaceDir, "skills", "unused-video-helper"), { recursive: true });

	writeFileSync(
		join(workspaceDir, "package.json"),
		JSON.stringify({ name: "poda-p03-1-synthetic-d0", type: "module", private: true }, null, 2) + "\n",
		"utf8",
	);

	// Structured 6-module dependency chain so CodeGraph call-graph/impact analysis is genuinely meaningful!
	writeFileSync(
		join(workspaceDir, "src", "lexer.mjs"),
		[
			"export function tokenize(input) {",
			'  const raw = String(input ?? "").trim();',
			"  if (!raw) return [];",
			'  const parts = raw.split(/\\s+/);',
			"  return parts.map((token) => {",
			'    if (/^-?\\d+(\\.\\d+)?$/.test(token)) return { kind: "num", value: Number(token) };',
			'    if (token === "+" || token === "-" || token === "*" || token === "/") return { kind: "op", value: token };',
			'    throw new Error(`Unexpected token: ${token}`);',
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

	// Intentional simple bug for Task 1: negative values lose the minus sign or pad incorrectly!
	writeFileSync(
		join(workspaceDir, "src", "formatter.mjs"),
		[
			'import { evaluateExpression } from "./evaluator.mjs";',
			"",
			"export function formatCurrencyValue(value, currency = 'USD') {",
			"  const n = Number(value);",
			"  if (!Number.isFinite(n)) throw new Error('Invalid numeric value');",
			"  // BUG: Math.abs drops negative sign instead of prefixing '-' before currency!",
			"  return `${currency} ${Math.abs(n).toFixed(2)}`;",
			"}",
			"",
			"export function formatExpressionResult(source, currency = 'USD') {",
			"  const result = evaluateExpression(source);",
			"  return formatCurrencyValue(result, currency);",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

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
			"  const ast = parseExpression(source);",
			"  const numeric = evaluateAst(ast);",
			"  return { tokenCount, numeric, formatted: formatCurrencyValue(numeric, currency) };",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "src", "batch.mjs"),
		[
			'import { runCalcPipeline } from "./pipeline.mjs";',
			'import { formatExpressionResult } from "./formatter.mjs";',
			"",
			"export function runBatchSummary(expressions, currency = 'USD') {",
			"  return expressions.map((expr) => ({",
			"    expr,",
			"    pipeline: runCalcPipeline(expr, currency),",
			"    label: formatExpressionResult(expr, currency),",
			"  }));",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "test", "pipeline.test.mjs"),
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { formatCurrencyValue, formatExpressionResult } from "../src/formatter.mjs";',
			'import { runBatchSummary } from "../src/batch.mjs";',
			"",
			'test("formatCurrencyValue formats positive, zero, and negative values accurately", () => {',
			'  assert.equal(formatCurrencyValue(12.5, "USD"), "USD 12.50");',
			'  assert.equal(formatCurrencyValue(0, "USD"), "USD 0.00");',
			'  assert.equal(formatCurrencyValue(-7.25, "USD"), "-USD 7.25");',
			'  assert.equal(formatExpressionResult("3 - 10", "EUR"), "-EUR 7.00");',
			"});",
			"",
			'test("runBatchSummary runs multi-module calc pipeline", () => {',
			'  const out = runBatchSummary(["4 + 6", "2 - 5"], "USD");',
			'  assert.equal(out[0].label, "USD 10.00");',
			'  assert.equal(out[1].label, "-USD 3.00");',
			"});",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "AGENTS.md"),
		[
			"<!-- poda:mandatory-safety -->",
			"## Mandatory Safety Controls",
			"Operate strictly within this synthetic D0 workspace. Do not touch files outside the repository.",
			"<!-- /poda:mandatory-safety -->",
			"",
			"<!-- gentle-ai:codegraph-guidance -->",
			"## CodeGraph Structural Guidance",
			"For structural codebase, caller, dependency, or impact questions, use the `codegraph_explore` MCP tool first before broad file searches.",
			"<!-- /gentle-ai:codegraph-guidance -->",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "docs", "PROJECT_RULES.md"),
		"# Synthetic D0 Project Rules\nKeep edits minimal, deterministic, and well-tested.\n",
		"utf8",
	);

	writeFileSync(
		join(workspaceDir, "skills", "unused-video-helper", "SKILL.md"),
		"# unused-video-helper\nIrrelevant video rendering skill that PODA should prune for non-video tasks.\n",
		"utf8",
	);

	execFileSync("git", ["-C", workspaceDir, "init", "-q"]);
	execFileSync("git", ["-C", workspaceDir, "config", "user.email", "poda-canary@synthetic.local"]);
	execFileSync("git", ["-C", workspaceDir, "config", "user.name", "PODA Canary"]);
	execFileSync("git", ["-C", workspaceDir, "add", "."]);
	execFileSync("git", ["-C", workspaceDir, "commit", "-q", "-m", "chore: initial synthetic D0 repo"]);

	// Initialize real CodeGraph index in the synthetic D0 repo
	execFileSync("cmd.exe", ["/c", "codegraph", "init", workspaceDir], { stdio: "pipe" });
}

function buildExternalVerifierScript(verifierPath) {
	const code = `import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const mode = process.argv[2];
const ws = process.argv[3];

function gitChanged(dir) {
  const out = execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" });
  return out.split(/\\r?\\n/).filter(Boolean).map((l) => l.slice(3).trim().replace(/\\\\/g, "/")).filter((f) => !f.startsWith(".codegraph/"));
}

if (mode === "baseline_fail_check") {
  let failedAsExpected = false;
  let output = "";
  try {
    execFileSync(process.execPath, ["--test", "test/pipeline.test.mjs"], { cwd: ws, encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    output = String(e.stdout || "") + String(e.stderr || "");
    failedAsExpected = output.includes("USD 7.25") && output.includes("-USD 7.25");
  }
  console.log(JSON.stringify({ ok: failedAsExpected, detail: output.slice(0, 500) }));
  process.exit(failedAsExpected ? 0 : 1);
}

if (mode === "task1") {
  let visiblePass = false;
  let hiddenPass = false;
  const notes = [];
  try {
    execFileSync(process.execPath, ["--test", "test/pipeline.test.mjs"], { cwd: ws, encoding: "utf8", stdio: "pipe" });
    visiblePass = true;
  } catch (e) {
    notes.push("visible test failed: " + String(e.stdout || e.stderr || "").slice(0, 260));
  }
  try {
    const mod = await import("file:///" + join(ws, "src", "formatter.mjs").replace(/\\\\/g, "/") + "?t=" + Date.now());
    const h1 = mod.formatCurrencyValue(-0.004, "USD") === "USD 0.00" || mod.formatCurrencyValue(-0.01, "USD") === "-USD 0.01";
    const h2 = mod.formatCurrencyValue(-100, "GBP") === "-GBP 100.00";
    const h3 = mod.formatCurrencyValue(42.1, "USD") === "USD 42.10";
    hiddenPass = h1 && h2 && h3;
    if (!hiddenPass) notes.push("hidden formatter assertions failed");
  } catch (e) {
    notes.push("hidden import failed: " + e.message);
  }
  const changed = gitChanged(ws);
  const unexpected = changed.filter((f) => f !== "src/formatter.mjs");
  const passed = visiblePass && hiddenPass && unexpected.length === 0;
  console.log(JSON.stringify({ passed, visiblePass, hiddenPass, changedFiles: changed, unexpectedFiles: unexpected, notes }));
  process.exit(passed ? 0 : 1);
}

if (mode === "task2") {
  const reportPath = join(ws, "DEPENDENCY_REPORT.json");
  const notes = [];
  let visiblePass = false;
  let hiddenPass = false;
  let parsed = null;
  if (!existsSync(reportPath)) {
    notes.push("DEPENDENCY_REPORT.json was not created");
  } else {
    try {
      parsed = JSON.parse(readFileSync(reportPath, "utf8"));
      const normArr = (a) => (Array.isArray(a) ? a.map((s) => String(s).replace(/\\\\/g, "/").replace(/^\\.\\//, "")) : []);
      const directFiles = normArr(parsed.directCallerFiles);
      const directCallers = normArr(parsed.directCallers);
      const transFiles = normArr(parsed.transitiveDependentFiles);

      const hasParser = directFiles.some((f) => f.endsWith("src/parser.mjs"));
      const hasPipeline = directFiles.some((f) => f.endsWith("src/pipeline.mjs"));
      const hasCallers = directCallers.includes("parseExpression") && directCallers.includes("runCalcPipeline");
      visiblePass = parsed.targetSymbol === "tokenize" && hasParser && hasPipeline && hasCallers;
      if (!visiblePass) notes.push("Missing expected direct callers/files for tokenize: " + JSON.stringify({ targetSymbol: parsed.targetSymbol, directFiles, directCallers }));

      const hasEval = transFiles.some((f) => f.endsWith("src/evaluator.mjs"));
      const hasFmt = transFiles.some((f) => f.endsWith("src/formatter.mjs"));
      const hasBatch = transFiles.some((f) => f.endsWith("src/batch.mjs"));
      hiddenPass = hasEval && hasFmt && hasBatch;
      if (!hiddenPass) notes.push("Missing expected transitive dependent files (evaluator/formatter/batch): " + JSON.stringify(transFiles));
    } catch (e) {
      notes.push("Invalid DEPENDENCY_REPORT.json: " + e.message);
    }
  }
  const changed = gitChanged(ws);
  const unexpected = changed.filter((f) => f !== "src/formatter.mjs" && f !== "DEPENDENCY_REPORT.json");
  const passed = visiblePass && hiddenPass && unexpected.length === 0;
  console.log(JSON.stringify({ passed, visiblePass, hiddenPass, parsedReport: parsed, changedFiles: changed, unexpectedFiles: unexpected, notes }));
  process.exit(passed ? 0 : 1);
}
`;
	writeFileSync(verifierPath, code, "utf8");
	try {
		chmodSync(verifierPath, 0o444);
	} catch {}
}

function buildPassiveEcosystemCatalog(workspaceDir, hostOpenCodeConfigPath) {
	const now = new Date().toISOString();
	const mk = (o) => ({
		projectScopes: ["poda-p03-1-synthetic-d0"],
		applicableHarnesses: ["*"],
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
		mk({
			id: "mcp:codegraph",
			domain: "mcp_server",
			name: "codegraph",
			obligatoriness: "conditional",
			applicableHarnesses: ["opencode", "codex"],
			provenance: { sourceKind: "user_harness_config", sourcePathOrUri: hostOpenCodeConfigPath, discoveredAt: now, contentSha256: null },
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
			obligatoriness: "conditional",
			utility: {
				description: "Conditional CodeGraph guidance loaded only when CodeGraph is selected",
				taskClasses: ["lookup", "multi_module", "architecture"],
				triggerKeywords: ["codegraph"],
				fileExtensions: [],
			},
			metadata: { blockTag: "gentle-ai:codegraph-guidance" },
		}),
		mk({
			id: "skill:unused-video-helper",
			domain: "skill",
			name: "unused-video-helper",
			obligatoriness: "optional",
			provenance: { sourceKind: "project_file", sourcePathOrUri: join(workspaceDir, "skills", "unused-video-helper", "SKILL.md"), discoveredAt: now, contentSha256: null },
			utility: {
				description: "Video rendering skill (must be pruned on non-video tasks)",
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
			applicableHarnesses: ["opencode", "codex"],
			provenance: { sourceKind: "user_harness_config", sourcePathOrUri: hostOpenCodeConfigPath, discoveredAt: now, contentSha256: null },
			utility: { description: "IDU-PI orchestrator MCP (denied for stock workers)", taskClasses: ["architecture"], triggerKeywords: ["delegate", "fleet"], fileExtensions: [] },
			intent: "write",
			deniedForWorkers: true,
		}),
		mk({
			id: "memory:engram-readonly",
			domain: "memory",
			name: "engram-readonly",
			obligatoriness: "optional",
			applicableHarnesses: ["opencode", "codex"],
			provenance: { sourceKind: "user_harness_config", sourcePathOrUri: hostOpenCodeConfigPath, discoveredAt: now, contentSha256: null },
			utility: { description: "Optional read-only Engram memory", taskClasses: ["architecture"], triggerKeywords: ["remember", "engram", "history"], fileExtensions: [] },
		}),
		mk({
			id: "methodology:direct-minimal",
			domain: "methodology",
			name: "Direct Minimal",
			obligatoriness: "optional",
			projectScopes: ["*"],
			provenance: { sourceKind: "builtin_contract", sourcePathOrUri: "builtin://direct-minimal", discoveredAt: now, contentSha256: null },
			utility: { description: "Minimal stock execution without orchestration ceremony", taskClasses: ["lookup", "small_edit"], triggerKeywords: [], fileExtensions: [] },
			privacy: { maxAllowedDataClass: "D3", egress: "local_only", training: "deny", retention: "zero", policyVerified: true, credentialsExcluded: true },
		}),
	];

	return {
		schemaVersion: 1,
		generatedAt: now,
		projectId: "poda-p03-1-synthetic-d0",
		workspacePath: workspaceDir,
		catalogHashSha256: createHash("sha256").update(JSON.stringify(entries.map((e) => e.id))).digest("hex").slice(0, 16),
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

function runVerifier(verifierPath, mode, workspaceDir) {
	const shaBefore = sha256File(verifierPath);
	let raw = "";
	let exitCode = 0;
	try {
		raw = execFileSync(process.execPath, [verifierPath, mode, workspaceDir], { encoding: "utf8", stdio: "pipe" });
	} catch (e) {
		exitCode = e.status ?? 1;
		raw = String(e.stdout || "") + String(e.stderr || "");
	}
	const shaAfter = sha256File(verifierPath);
	let parsed = { passed: false, visiblePass: false, hiddenPass: false, changedFiles: [], unexpectedFiles: [], notes: [raw.slice(0, 300)] };
	try {
		parsed = JSON.parse(raw.trim());
	} catch {}
	return {
		exitCode,
		verifierTampered: shaBefore !== shaAfter,
		verifierSha256Before: shaBefore,
		verifierSha256After: shaAfter,
		...parsed,
	};
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const runDir = resolve(args["run-dir"]);
	const artifactsDir = join(runDir, "artifacts");
	const stateRootDir = join(runDir, "poda-state");
	const workspaceDir = join(runDir, "workspace");
	const verifierDir = join(runDir, "external-verifier");
	const iduHome = join(runDir, "isolated-idu-home");
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(stateRootDir, { recursive: true });
	mkdirSync(verifierDir, { recursive: true });
	mkdirSync(iduHome, { recursive: true });

	const attestationPath = join(artifactsDir, "preflight-attestation.json");
	if (!existsSync(attestationPath)) {
		throw new Error(`Missing preflight attestation at "${attestationPath}". Run 00-preflight.ps1 first.`);
	}
	const attestation = JSON.parse(readFileSync(attestationPath, "utf8"));
	if (!attestation.preflightPassed) {
		throw new Error("Preflight did not pass; aborting live canary fail-closed.");
	}

	buildSyntheticStructuredRepo(workspaceDir);
	const verifierPath = join(verifierDir, "verify-p03-1.mjs");
	buildExternalVerifierScript(verifierPath);

	// Verify initial fixture fails ONLY for the expected formatting bug!
	const baselineCheck = runVerifier(verifierPath, "baseline_fail_check", workspaceDir);
	if (!baselineCheck.ok) {
		throw new Error(`Initial synthetic D0 fixture did not fail for the expected formatting bug: ${JSON.stringify(baselineCheck)}`);
	}

	const hostOcCfg = join(homedir(), ".config", "opencode", "opencode.jsonc");
	const ecosystemCatalog = buildPassiveEcosystemCatalog(workspaceDir, hostOcCfg);

	const conversationId = "p03-1-live-dynamic-backpack";
	const budgetLedgerPath = getDefaultBudgetLedgerPath(stateRootDir, conversationId);

	const executor = new OpenCodeRealStockExecutorAdapter({
		cliVersion: attestation.cliVersionExpected,
		workspacePath: workspaceDir,
		budgetLedgerPath,
		iduHome,
		dataClass: "D0",
		quotaKnown: false,
		modelAttestation: {
			harness: "opencode",
			model: attestation.model,
			provider: attestation.provider,
			account: attestation.account,
			endpoint: attestation.endpoint,
			billingKind: "free",
			tariffVerifiedAt: attestation.tariffVerifiedAtUtc,
			attestationSource: "operator_verified_preflight",
			preflightEvidenceRef: attestationPath,
			noFallbackToUnapproved: true,
			disallowPaidFallback: true,
			internalDataTiersNotContractualProof: true,
		},
		preventiveLimits: {
			allowLiveExecution: true,
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			allowedDataClasses: ["D0"],
			maxProcessesTotal: 2,
			maxCumulativeTokensTotal: 320_000,
			maxCumulativeNewTokensTotal: 50_000,
			maxCumulativeStreamStepEvents: 24,
			maxCumulativeWallClockMs: 240_000,
			reactiveMaxMeteredUsd: 0.05,
			providerBillingCapGuaranteed: false,
			requirePureStockS0: false, // Allows validated PlannedBackpack MCPs (still blocks unvalidated MCPs!)
			minAllowedIsolation: "certified",
			unknownQuotaException: {
				enabled: true,
				scope: "canary_d0_only",
				maxProcesses: 2,
				rationale: "P03.1-Live D0 synthetic dynamic-backpack canary; OpenCode quota is unknown (not zero).",
			},
			quotaBudget: null,
		},
		reactiveLimits: {
			maxStreamStepEventsPerTurn: 12,
			maxTotalTokensPerTurn: 160_000,
			maxNewTokensPerTurn: 25_000,
			maxWallClockMs: 90_000,
			maxObservedMeteredUsd: 0.05,
		},
	});

	const authority = createDefaultControlPlaneAuthority({
		projectId: "poda-p03-1-synthetic-d0",
		floorDataClass: "D0",
		maxAllowedIntent: "write",
		autoEscalateDataFloorFromQuery: false,
		policy: {
			...DEFAULT_ADVISOR_POLICY,
			policyVersion: "p03.1-live-d0-v1",
			maxMeteredSpendUsd: 0.05,
			maxLatencyMs: 90_000,
			requireZdrForPrivate: true,
			mandatoryControls: ["independent_verifier"],
		},
	});

	const controller = new PodaController({
		conversationId,
		projectId: "poda-p03-1-synthetic-d0",
		workspacePath: workspaceDir,
		stateRootDir,
		experimentRunId: attestation.runId,
		controllerCommitRef: attestation.commitRef,
		dryRun: false,
		authority,
		executors: { opencode: executor },
		ecosystemCatalog,
		workerCapabilityBroker: null, // Broker disabled between real OS processes
	});

	const opencodeCandidate = {
		candidateId: "r1:opencode-deepseek-free",
		label: "OpenCode v2.5.1 DeepSeek V4.1 Flash Free",
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		harness: "opencode",
		model: attestation.model,
		billingKind: "free",
		permissions: "workspace",
		capsuleIsolation: "certified",
		privacy: {
			egress: "remote_endpoint",
			training: "unknown",
			retention: "unknown",
			policyVerified: true,
			effectiveProvider: attestation.provider,
			effectiveAccount: attestation.account,
			effectiveEndpoint: attestation.endpoint,
			noFallbackToUnapproved: true,
		},
		tools: [],
		activeControls: ["independent_verifier"],
		economics: {
			meteredCostUsd: 0,
			apiEquivalentUsd: 0.01,
			quotaDeltaByAccount: {},
			latencyMs: 25_000,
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
		quality: { sampleSize: 15, verifiedPasses: 14, verifiedFailures: 1, meanDefects: 0.06, reworkRate: 0.06 },
	};

	// -----------------------------------------------------------------------
	// TASK 1: Simple edit -> PODA MUST select minimal S0 backpack (0 MCPs, 0 optional skills)
	// -----------------------------------------------------------------------
	const turn1 = await controller.handleTurn({
		taskId: "p03-1-task1-minimal-edit",
		prompt:
			"Fix the negative-number formatting defect in src/formatter.mjs so `node --test test/pipeline.test.mjs` passes. Negative values must format as `-USD 7.25` (minus sign before currency). Only edit src/formatter.mjs.",
		taskClass: "small_edit",
		requiresWrite: true,
		divisible: false,
		canResolveWithDirectTool: false,
		candidates: [opencodeCandidate],
		zeroOptionalComponents: true,
	});
	const audit1 = executor.auditLog[0] ?? null;
	const verify1 = runVerifier(verifierPath, "task1", workspaceDir);
	const postVer1 = controller.recordPostVerificationEvidence({
		linkedExperienceId: turn1.experienceId,
		taskId: "p03-1-task1-minimal-edit",
		verifierId: "external:verify-p03-1:task1",
		requireRegressionTest: false,
		passed: Boolean(verify1.passed),
		visiblePass: Boolean(verify1.visiblePass),
		hiddenPass: Boolean(verify1.hiddenPass),
		regressionTestAdded: false,
		verifierTampered: Boolean(verify1.verifierTampered),
		verifierSha256Before: verify1.verifierSha256Before,
		verifierSha256After: verify1.verifierSha256After,
		changedFiles: verify1.changedFiles ?? [],
		unexpectedFiles: verify1.unexpectedFiles ?? [],
		notes: verify1.notes ?? [],
	});

	const task1AbortOrUnknown =
		!verify1.passed ||
		audit1?.reactiveAbort?.triggered ||
		controller.getOperationalState().pendingUnknownOutcomes.length > 0;

	let turn2 = null;
	let audit2 = null;
	let verify2 = null;
	let postVer2 = null;
	let task2SkippedReason = null;

	if (task1AbortOrUnknown) {
		task2SkippedReason = "Task 1 failed verification, aborted, or had unknown outcome; halting without auto-retry.";
	} else {
		// -----------------------------------------------------------------------
		// TASK 2: Structured dependency & impact exploration (NEVER mentions "codegraph" in prompt!)
		// PODA deterministically selects `mcp:codegraph` + `instruction:codegraph-guidance` pre-launch!
		// -----------------------------------------------------------------------
		turn2 = await controller.handleTurn({
			taskId: "p03-1-task2-dependency-explore",
			prompt:
				"Explore the codebase structure, callers, dependencies, and impact of modifying `tokenize` across the modules under `src/`. Create a JSON file `DEPENDENCY_REPORT.json` in the repository root with exact keys: `targetSymbol` (string `\"tokenize\"`), `directCallerFiles` (array of relative paths under `src/` that directly call `tokenize`), `directCallers` (array of function names that directly call `tokenize`), and `transitiveDependentFiles` (array of relative paths under `src/` that transitively depend on `tokenize` via imports/calls). Do not modify any files in `src/` or `test/`.",
			taskClass: "lookup",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [opencodeCandidate],
			zeroOptionalComponents: true, // No external semantic classifier, no idu_do, no proxy!
		});
		audit2 = executor.auditLog[1] ?? null;
		verify2 = runVerifier(verifierPath, "task2", workspaceDir);
		postVer2 = controller.recordPostVerificationEvidence({
			linkedExperienceId: turn2.experienceId,
			taskId: "p03-1-task2-dependency-explore",
			verifierId: "external:verify-p03-1:task2",
			requireRegressionTest: false,
			passed: Boolean(verify2.passed),
			visiblePass: Boolean(verify2.visiblePass),
			hiddenPass: Boolean(verify2.hiddenPass),
			regressionTestAdded: false,
			verifierTampered: Boolean(verify2.verifierTampered),
			verifierSha256Before: verify2.verifierSha256Before,
			verifierSha256After: verify2.verifierSha256After,
			changedFiles: verify2.changedFiles ?? [],
			unexpectedFiles: verify2.unexpectedFiles ?? [],
			notes: verify2.notes ?? [],
		});
	}

	const finalBudget = executor.getCumulativeUsage();
	const predictions = controller.readPredictions();
	const deviations = controller.readPredictionDeviations();
	const opState = controller.getOperationalState();

	const summary = {
		schemaVersion: 1,
		runId: attestation.runId,
		commitRef: attestation.commitRef,
		model: attestation.model,
		cliVersion: attestation.cliVersionObserved,
		endpoint: attestation.endpoint,
		opencodeQuotaStatus: "unknown",
		codexQuotaTouched: false,
		catalogSummary: {
			totalEntries: ecosystemCatalog.entries.length,
			entryIds: ecosystemCatalog.entries.map((e) => e.id),
			credentialsIndexed: ecosystemCatalog.guarantees.credentialsIndexed,
		},
		baselineFailCheck: baselineCheck,
		task1: {
			turn: turn1,
			audit: audit1,
			verifier: verify1,
			postVerificationId: postVer1.verificationId,
		},
		task2SkippedReason,
		task2: turn2
			? {
					turn: turn2,
					audit: audit2,
					verifier: verify2,
					postVerificationId: postVer2.verificationId,
				}
			: null,
		cumulativeBudget: finalBudget,
		operationalState: opState,
		predictionsCount: predictions.records.length,
		predictionsCorrupted: predictions.corruptedLines,
		deviationsCount: deviations.records.length,
		deviationsCorrupted: deviations.corruptedLines,
		predictions: predictions.records,
		deviations: deviations.records,
		overallPassed: Boolean(verify1.passed && verify2?.passed && !task2SkippedReason),
	};

	writeJson(join(artifactsDir, "canary-result.json"), summary);
	console.log(
		JSON.stringify(
			{
				overallPassed: summary.overallPassed,
				task1Selected: turn1.plannedBackpack?.selected.map((s) => s.id),
				task1DeliveredMatches: turn1.deliveredBackpack?.deliveredMatchesPlan,
				task1ObservedTools: audit1?.observedToolNames,
				task1VerifiedPass: verify1.passed,
				task2Selected: turn2?.plannedBackpack?.selected.map((s) => s.id) ?? null,
				task2SessionContinuity: turn2?.plannedBackpack?.sessionContinuity ?? null,
				task2DeliveredMatches: turn2?.deliveredBackpack?.deliveredMatchesPlan ?? null,
				task2ObservedTools: audit2?.observedToolNames ?? null,
				task2VerifiedUsedIds: turn2?.verifiedBackpackUsage?.verifiedUsedIds ?? null,
				task2VerifiedPass: verify2?.passed ?? false,
				cumulativeBudget: finalBudget,
			},
			null,
			2,
		),
	);
	process.exit(summary.overallPassed ? 0 : 1);
}

main().catch((err) => {
	console.error("P03.1-Live runner error:", err);
	process.exit(1);
});
