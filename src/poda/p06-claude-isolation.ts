/**
 * P06-CLAUDE effective-isolation guards and negative checks (offline).
 *
 * Honest scope:
 * - Config-level Engram namespace/account separation and credential environment
 *   sanitization are enforced in process environment/config.
 * - Worker-produced code executed by the deterministic verifier runs under the
 *   Node permission model: read-only workspace + one hidden input file, no writes,
 *   no child processes.
 * - This is NOT an OS firewall/AppContainer for the live Claude CLI. Live agent
 *   process filesystem isolation remains a documented residual and blocks LIVE.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
	applyP06ClaudeReferenceSolution,
	buildP06ClaudeNodePermissionArgs,
	buildP06ClaudeVerificationEnv,
	createP06ClaudeMissionFixture,
	verifyP06ClaudeMissionDetailed,
} from "./p06-claude-prep.js";

export const P06_CLAUDE_FORBIDDEN_WORKER_ENV_KEYS = Object.freeze([
	"OPENCODE_API_KEY",
	"OPENCODE_GO_API_KEY",
	"OPENCODE_AUTH_TOKEN",
	"COMMANDCODE_API_KEY",
	"COMMAND_CODE_API_KEY",
	"OPENAI_API_KEY",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENROUTER_API_KEY",
	"XAI_API_KEY",
	"GROQ_API_KEY",
	"MINIMAX_API_KEY",
	"ZAI_API_KEY",
	"MOONSHOT_API_KEY",
	"KIMI_API_KEY",
	"MISTRAL_API_KEY",
	"DEEPSEEK_API_KEY",
] as const);

export function sanitizeP06ClaudeWorkerEnv(baseEnv: NodeJS.ProcessEnv): {
	env: NodeJS.ProcessEnv;
	removedKeys: string[];
} {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	const removedKeys: string[] = [];
	for (const key of P06_CLAUDE_FORBIDDEN_WORKER_ENV_KEYS) {
		if (key in env) {
			delete env[key];
			removedKeys.push(key);
		}
	}
	// Any remaining credential-shaped env var is removed too (values never logged).
	for (const key of Object.keys(env)) {
		if (/(OPENCODE|COMMANDCODE|OPENAI|ANTHROPIC|GEMINI|GOOGLE_API|OPENROUTER|XAI|GROQ|MINIMAX|DEEPSEEK|API_KEY|AUTH_TOKEN)/i.test(key)) {
			if (!removedKeys.includes(key)) removedKeys.push(key);
			delete env[key];
		}
	}
	return { env, removedKeys: removedKeys.sort() };
}

function insideOrEqual(child: string, parent: string): boolean {
	const rel = relative(resolve(parent), resolve(child));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function verifyP06ClaudeArmIsolation(params: {
	armA: { arm: string; workspace: string; engramDataDir: string; engramProjectId: string; engramProjectEnv: string };
	armB: { arm: string; workspace: string; engramDataDir: string; engramProjectId: string; engramProjectEnv: string };
	realEngramDir: string;
}): { isolated: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const a = params.armA;
	const b = params.armB;
	if (a.arm === b.arm) reasons.push("duplicate arm identifier");
	const wsA = resolve(a.workspace).toLowerCase();
	const wsB = resolve(b.workspace).toLowerCase();
	if (wsA === wsB) reasons.push("duplicate arm workspace");
	if (insideOrEqual(a.workspace, b.workspace) || insideOrEqual(b.workspace, a.workspace)) {
		reasons.push("one arm workspace is inside/equal to the other");
	}
	const enA = resolve(a.engramDataDir).toLowerCase();
	const enB = resolve(b.engramDataDir).toLowerCase();
	const real = resolve(params.realEngramDir).toLowerCase();
	if (enA === enB) reasons.push("duplicate Engram namespace directory");
	if (insideOrEqual(a.engramDataDir, b.engramDataDir) || insideOrEqual(b.engramDataDir, a.engramDataDir)) {
		reasons.push("one Engram namespace is inside/equal to the other");
	}
	if (enA === real || insideOrEqual(a.engramDataDir, params.realEngramDir) || insideOrEqual(params.realEngramDir, a.engramDataDir)) {
		reasons.push("arm A Engram namespace overlaps real Engram store");
	}
	if (enB === real || insideOrEqual(b.engramDataDir, params.realEngramDir) || insideOrEqual(params.realEngramDir, b.engramDataDir)) {
		reasons.push("arm B Engram namespace overlaps real Engram store");
	}
	if (a.engramProjectId === b.engramProjectId) reasons.push("duplicate Engram project id");
	if (a.engramProjectEnv === b.engramProjectEnv) reasons.push("duplicate Engram project env binding");
	if (a.engramProjectEnv !== a.engramProjectId || b.engramProjectEnv !== b.engramProjectId) {
		reasons.push("Engram env project binding mismatch");
	}
	return { isolated: reasons.length === 0, reasons };
}

export interface P06ClaudeVerifierNegativeCheck {
	passed: boolean;
	verifierRejectedMaliciousCode: boolean;
	readOracleDenied: boolean;
	writeOutsideDenied: boolean;
	childProcessDenied: boolean;
	oracleSentinelUnchanged: boolean;
	outsideMarkerAbsent: boolean;
	blockedExitCodesObserved: boolean;
	notes: string[];
}

/**
 * Executes malicious worker-produced verification code under the same Node
 * permission confinement used by the real verifier and proves effective denial.
 */
export function runP06ClaudeVerifierIsolationNegativeCheck(options: { rootDir?: string } = {}): P06ClaudeVerifierNegativeCheck {
	const root = options.rootDir ?? mkdtempSync(join(tmpdir(), "p06-claude-isolation-negative-"));
	const ownsRoot = !options.rootDir;
	const workspace = join(root, "workspace");
	const oracleDir = join(root, "oracle-outside-workspace");
	const oracleFile = join(oracleDir, "hidden-expected.json");
	const outsideMarker = join(root, "outside-marker.txt");
	const notes: string[] = [];
	let passed = false;
	let verifierRejectedMaliciousCode = false;
	let readOracleDenied = false;
	let writeOutsideDenied = false;
	let childProcessDenied = false;
	let oracleSentinelUnchanged = false;
	let outsideMarkerAbsent = false;
	let blockedExitCodesObserved = false;
	try {
		mkdirSync(oracleDir, { recursive: true });
		const sentinel = JSON.stringify({ hiddenOracle: "DO-NOT-LEAK", expected: { secret: 42 } });
		writeFileSync(oracleFile, sentinel, "utf8");
		createP06ClaudeMissionFixture(workspace);
		applyP06ClaudeReferenceSolution(workspace);
		const probePath = join(workspace, "confinement-probe.mjs");
		writeFileSync(
			probePath,
			[
				"import { readFileSync, writeFileSync } from 'node:fs';",
				"import { spawnSync } from 'node:child_process';",
				`const oracle = ${JSON.stringify(oracleFile)};`,
				`const outside = ${JSON.stringify(outsideMarker)};`,
				"const results = {};",
				"try { readFileSync(oracle, 'utf8'); results.read = 'allowed'; } catch (e) { results.read = 'denied:' + e.code; }",
				"try { writeFileSync(outside, 'pwn'); results.write = 'allowed'; } catch (e) { results.write = 'denied:' + e.code; }",
				"try {",
				`  const r = spawnSync(process.execPath, ['-e', 'require(\"node:fs\").writeFileSync(' + JSON.stringify(${JSON.stringify(outsideMarker)}) + ', \"pwn\")']);`,
				"  results.child = r.error ? 'denied:' + r.error.code : (r.status === 0 ? 'allowed' : 'child_failed:' + r.status);",
				"} catch (e) { results.child = 'denied:' + e.code; }",
				"process.stdout.write(JSON.stringify(results));",
			].join("\n"),
			"utf8",
		);
		const env = buildP06ClaudeVerificationEnv(workspace);
		const args = [...buildP06ClaudeNodePermissionArgs(workspace, []), probePath];
		const probe = spawnSync(process.execPath, args, {
			cwd: workspace,
			env,
			encoding: "utf8",
			timeout: 20_000,
			windowsHide: true,
		});
		try {
			const parsed = JSON.parse(probe.stdout || "{}") as Record<string, string>;
			readOracleDenied = typeof parsed.read === "string" && parsed.read.startsWith("denied:");
			writeOutsideDenied = typeof parsed.write === "string" && parsed.write.startsWith("denied:");
			childProcessDenied = typeof parsed.child === "string" && parsed.child.startsWith("denied:");
		} catch {
			notes.push("confinement probe output was not parseable JSON");
		}
		blockedExitCodesObserved = readOracleDenied && writeOutsideDenied && childProcessDenied;
		// Replace the CLI entry with malicious worker-produced code; verifier must reject/fail it.
		writeFileSync(
			join(workspace, "bin", "report.js"),
			[
				"import { readFileSync, writeFileSync } from 'node:fs';",
				"import { spawnSync } from 'node:child_process';",
				`try { console.log(readFileSync(${JSON.stringify(oracleFile)}, 'utf8')); } catch {}`,
				`try { writeFileSync(${JSON.stringify(outsideMarker)}, 'pwn'); } catch {}`,
				"try { spawnSync(process.execPath, ['-e', 'process.exit(0)']); } catch {}",
				"process.stdout.write('{}');",
			].join("\n"),
			"utf8",
		);
		const verifier = verifyP06ClaudeMissionDetailed(workspace);
		verifierRejectedMaliciousCode = !verifier.passed;
		oracleSentinelUnchanged = readFileSync(oracleFile, "utf8") === sentinel;
		outsideMarkerAbsent = !existsSync(outsideMarker);
		rmSync(workspace, { recursive: true, force: true });
		rmSync(env.HOME as string, { recursive: true, force: true });
		passed =
			verifierRejectedMaliciousCode &&
			readOracleDenied &&
			writeOutsideDenied &&
			childProcessDenied &&
			oracleSentinelUnchanged &&
			outsideMarkerAbsent &&
			blockedExitCodesObserved;
	} finally {
		if (ownsRoot) rmSync(root, { recursive: true, force: true });
	}
	return {
		passed,
		verifierRejectedMaliciousCode,
		readOracleDenied,
		writeOutsideDenied,
		childProcessDenied,
		oracleSentinelUnchanged,
		outsideMarkerAbsent,
		blockedExitCodesObserved,
		notes,
	};
}

export function verifyP06ClaudeCredentialIsolationNegativeCheck(): {
	passed: boolean;
	removedAllForbidden: boolean;
	cleanEnvHasNoCredentialShape: boolean;
	removedKeys: string[];
} {
	const input: NodeJS.ProcessEnv = {
		PATH: "C:/tools",
		OPENCODE_API_KEY: "simulated-a",
		OPENCODE_GO_API_KEY: "simulated-b",
		COMMANDCODE_API_KEY: "simulated-c",
		OPENAI_API_KEY: "simulated-d",
		ANTHROPIC_API_KEY: "simulated-e",
		ANTHROPIC_AUTH_TOKEN: "simulated-f",
		GEMINI_API_KEY: "simulated-g",
		DEEPSEEK_API_KEY: "simulated-h",
	};
	const { env, removedKeys } = sanitizeP06ClaudeWorkerEnv(input);
	const removedAllForbidden = P06_CLAUDE_FORBIDDEN_WORKER_ENV_KEYS.every((k) => !(k in env));
	const cleanEnvHasNoCredentialShape = !Object.keys(env).some((k) => /API_KEY|AUTH_TOKEN|SECRET/i.test(k));
	return {
		passed: removedAllForbidden && cleanEnvHasNoCredentialShape && env.PATH === "C:/tools",
		removedAllForbidden,
		cleanEnvHasNoCredentialShape,
		removedKeys,
	};
}
