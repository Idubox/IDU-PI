import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { runPostflight, runPreflight } from "../src/quality.js";
import {
	evaluateRemediationsForDispatch,
	loadRemediations,
	openVersionQuarantine,
	releaseHarnessQuarantines,
} from "../src/remediations.js";
import { captureCliFingerprint, clearCliFingerprintCache } from "../src/cli-fingerprint.js";
import { contractHash, type CapabilityReport } from "../src/cli-capabilities.js";
import { checkChangedCli } from "../src/cli-changed.js";
import type { RunRecord, RunnerSpec } from "../src/types.js";

test("PRUEBA DE FUEGO — Golpe 1 (Capa 2 .idu/checks.json): cheap worker omitting coupled file is blocked before merge and passes once fixed", () => {
	const repoDir = mkdtempSync(join(tmpdir(), "idu-fire-golpe1-repo-"));
	const iduHome = mkdtempSync(join(tmpdir(), "idu-fire-golpe1-home-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		mkdirSync(join(repoDir, ".idu"), { recursive: true });
		mkdirSync(join(repoDir, "src", "generated"), { recursive: true });
		writeFileSync(
			join(repoDir, "package.json"),
			JSON.stringify({ name: "fire-app", scripts: { "test:types": "echo ok" } }),
			"utf8",
		);
		writeFileSync(
			join(repoDir, ".idu", "checks.json"),
			JSON.stringify({
				schemaVersion: 1,
				couplingRules: [
					{
						id: "schema-types-sync",
						description: "Editing src/schema.ts requires regenerating src/generated/types.ts",
						whenChanged: ["src/schema.ts"],
						requireAlsoChanged: ["src/generated/**"],
						recommendedPackageScript: "test:types",
						severity: "error",
					},
				],
			}),
			"utf8",
		);

		runPreflight({
			request: "Update schema field",
			expectedFiles: ["src/schema.ts", "src/generated/types.ts"],
			cwd: repoDir,
			iduHome,
		});

		// Cheap worker edits ONLY src/schema.ts, forgetting src/generated/types.ts
		writeFileSync(join(repoDir, "src", "schema.ts"), "export interface User { id: string; role: string; }\n", "utf8");
		const blocked = runPostflight({
			taskId: "fire-golpe-1",
			expectedFiles: ["src/schema.ts", "src/generated/types.ts"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(blocked.blastRadiusSafe, false, "Golpe 1 must block missing coupled file");
		assert.equal(blocked.couplingViolations[0]?.ruleId, "schema-types-sync");
		assert.deepEqual(blocked.recommendedScripts, ["test:types"]);

		// Worker regenerates the coupled file -> gate clears
		writeFileSync(join(repoDir, "src", "generated", "types.ts"), "export type UserRole = string;\n", "utf8");
		const passed = runPostflight({
			taskId: "fire-golpe-1-fixed",
			expectedFiles: ["src/schema.ts", "src/generated/types.ts"],
			cwd: repoDir,
			iduHome,
		});
		assert.equal(passed.blastRadiusSafe, true);
		assert.deepEqual(passed.couplingViolations, []);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("PRUEBA DE FUEGO — Golpe 2 (Carril A live runner.js): real runner subprocess writes account breaker to remediations.json on 429 and next dispatch blocks vs --no-rules", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-fire-golpe2-home-"));
	const workDir = mkdtempSync(join(tmpdir(), "idu-fire-golpe2-work-"));
	try {
		const sessionsDir = join(iduHome, "sessions");
		const logsDir = join(iduHome, "logs");
		const runtimeDir = join(iduHome, "runtime");
		mkdirSync(sessionsDir, { recursive: true });
		mkdirSync(logsDir, { recursive: true });
		mkdirSync(runtimeDir, { recursive: true });

		// Fake CLI script that exits 0 while emitting a real Claude 429 rate-limit error envelope
		const fakeCli = join(workDir, "fake-claude.mjs");
		writeFileSync(
			fakeCli,
			[
				'console.log(JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", content: [] } }));',
				'console.log(JSON.stringify({ type: "result", is_error: true, result: "Weekly limit reached", error: { status: 429, code: "rate_limit_error", message: "Weekly limit reached" } }));',
			].join("\n") + "\n",
			"utf8",
		);

		const runId = "IDU-FIRE-GOLPE2";
		const sessionPath = join(sessionsDir, `${runId}.json`);
		const logPath = join(logsDir, `${runId}.log`);
		const pidPath = join(runtimeDir, `${runId}.pid`);
		const runnerPidPath = join(runtimeDir, `${runId}.runner.pid`);
		const specPath = join(runtimeDir, `${runId}.spec.json`);

		const initialRecord: RunRecord = {
			runId,
			sessionId: "sess-fire-2",
			request: { task: "Audit module", profile: "consult-1", workingDir: workDir },
			profile: { harness: "claude", provider: "anthropic", model: "opus", permissions: "read-only" },
			command: process.execPath,
			args: [fakeCli],
			status: "running",
			exitCode: null,
			startedAt: new Date().toISOString(),
			logPath,
		};
		writeFileSync(sessionPath, JSON.stringify(initialRecord, null, 2), "utf8");

		const spec: RunnerSpec = {
			runId,
			sessionId: "sess-fire-2",
			harness: "claude",
			command: process.execPath,
			args: [fakeCli],
			workingDir: workDir,
			env: { IDU_HOME: iduHome, IDU_WORKER: "true", IDU_WORKER_ENGRAM_WRITE: "false" },
			logPath,
			sessionPath,
			pidPath,
			runnerPidPath,
			specPath,
			startedAt: initialRecord.startedAt,
			timeoutMs: 30_000,
			hardCapMs: 60_000,
		};
		writeFileSync(specPath, JSON.stringify(spec, null, 2), "utf8");

		// Execute the REAL compiled runner.js daemon end-to-end
		const runnerJs = resolve("dist", "src", "runner.js");
		let runnerExit = 0;
		try {
			execFileSync(process.execPath, [runnerJs, "--spec", specPath], {
				env: { ...process.env, IDU_HOME: iduHome },
				stdio: "pipe",
				timeout: 20_000,
				windowsHide: true,
			});
		} catch (err: unknown) {
			runnerExit = (err as { status?: number }).status ?? 1;
		}
		assert.equal(runnerExit, 1, "runner.js must exit 1 on exit-0 429 error envelope");

		// 1. Verify RunRecord captured honest closed sensors
		const finalRec = JSON.parse(readFileSync(sessionPath, "utf8")) as RunRecord;
		assert.equal(finalRec.status, "failed");
		assert.equal(finalRec.errorClass, "QUOTA_EXHAUSTED");
		assert.equal(finalRec.failureOrigin, "provider_or_account");
		assert.equal(finalRec.reportedModel, "claude-opus-5-5");
		assert.ok(finalRec.cliBinarySha256 && finalRec.cliBinarySha256.length === 64);

		// 2. Verify runner.js AUTOMATICALLY wrote the account-wide breaker to remediations.json
		const rem = loadRemediations({ iduHome }).doc;
		assert.ok(
			rem.accountBreakers["anthropic:claude-subscription"],
			"runner.js must automatically open account breaker on live QUOTA_EXHAUSTED",
		);

		// 3. Next dispatch on ANOTHER profile sharing that account (design-1) is blocked automatically
		const nextBlocked = evaluateRemediationsForDispatch({
			profileName: "design-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			baseTimeoutMs: 600_000,
			iduHome,
		});
		assert.equal(nextBlocked.blockedBy?.kind, "account_breaker");
		assert.ok(nextBlocked.activeRuleSetHash && nextBlocked.activeRuleSetHash !== "none");

		// 4. --no-rules immediately bypasses the breaker with activeRuleSetHash: null
		const nextBypassed = evaluateRemediationsForDispatch({
			profileName: "design-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			baseTimeoutMs: 600_000,
			noRules: true,
			iduHome,
		});
		assert.equal(nextBypassed.blockedBy, null);
		assert.equal(nextBypassed.activeRuleSetHash, null);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("PRUEBA DE FUEGO — Golpe 3 (SHA Canary + Quarantine + Kill-Switch): binary SHA change fires 1 local check, quarantines broken version, --no-rules bypasses, and fixed SHA auto-releases", async () => {
	clearCliFingerprintCache();
	const iduHome = mkdtempSync(join(tmpdir(), "idu-fire-golpe3-home-"));
	const cliDir = mkdtempSync(join(tmpdir(), "idu-fire-golpe3-cli-"));
	try {
		const pkgPath = join(cliDir, "package.json");
		const cliScript = join(cliDir, "opencode-cli.js");
		writeFileSync(pkgPath, JSON.stringify({ name: "fake-opencode", version: "2.4.0" }), "utf8");
		writeFileSync(cliScript, "console.log('v2.4.0');\n", "utf8");

		const fp1 = captureCliFingerprint(process.execPath, [cliScript], { skipVersionProbe: true });
		let canaries = 0;
		const report = (version: string, sha: string, unsafe: boolean): CapabilityReport => ({
			harness: "opencode",
			version,
			sha,
			contract: contractHash("opencode"),
			at: new Date().toISOString(),
			tookMs: 1,
			checks: [unsafe ? { id: "isolation", state: "failed", detail: "the user's own setup reached the model" } : { id: "start", state: "ok", detail: "" }],
		});

		// Seed healthy v2.4.0
		await checkChangedCli({
			harness: "opencode",
			fingerprint: fp1,
			iduHome,
			check: async () => {
				canaries += 1;
				return report("2.4.0", fp1.cliBinarySha256 ?? "", false);
			},
		});
		assert.equal(canaries, 0);

		// Upgrade binary on disk to broken v2.5.0
		writeFileSync(pkgPath, JSON.stringify({ name: "fake-opencode", version: "2.5.0" }), "utf8");
		writeFileSync(cliScript, "console.log('v2.5.0-broken-protocol');\n", "utf8");
		const future1 = new Date(Date.now() + 5_000);
		utimesSync(cliScript, future1, future1);

		const fp2 = captureCliFingerprint(process.execPath, [cliScript], { skipVersionProbe: true });
		assert.notEqual(fp2.cliBinarySha256, fp1.cliBinarySha256);

		const brokenOutcome = await checkChangedCli({
			harness: "opencode",
			fingerprint: fp2,
			iduHome,
			check: async () => {
				canaries += 1;
				return report("2.5.0", fp2.cliBinarySha256 ?? "", true);
			},
			onUnsafe: (ev) => {
				openVersionQuarantine({
					harness: ev.harness,
					cliVersion: ev.cliVersion,
					cliBinarySha256: ev.cliBinarySha256,
					errorClass: "HARNESS_ERROR_ENVELOPE",
					reason: ev.reason,
					iduHome,
				});
			},
		});
		assert.equal(canaries, 1, "SHA change must trigger exactly 1 local check");
		assert.equal(brokenOutcome?.checks[0]?.state, "failed");

		// Dispatch blocks broken opencode@2.5.0 automatically
		const quarantined = evaluateRemediationsForDispatch({
			profileName: "work-1",
			profile: { harness: "opencode", provider: "nan", model: "deepseek-v4-flash" },
			cliVersion: fp2.cliVersion,
			baseTimeoutMs: 300_000,
			iduHome,
		});
		assert.equal(quarantined.blockedBy?.kind, "version_quarantine");

		// --no-rules turns off quarantine instantly
		const bypassed = evaluateRemediationsForDispatch({
			profileName: "work-1",
			profile: { harness: "opencode", provider: "nan", model: "deepseek-v4-flash" },
			cliVersion: fp2.cliVersion,
			baseTimeoutMs: 300_000,
			noRules: true,
			iduHome,
		});
		assert.equal(bypassed.blockedBy, null);
		assert.equal(bypassed.activeRuleSetHash, null);

		// Upgrade binary to fixed v2.5.1 -> 1 local check passes -> auto-releases quarantine
		writeFileSync(pkgPath, JSON.stringify({ name: "fake-opencode", version: "2.5.1" }), "utf8");
		writeFileSync(cliScript, "console.log('v2.5.1-fixed-protocol-clean');\n", "utf8");
		const future2 = new Date(Date.now() + 10_000);
		utimesSync(cliScript, future2, future2);

		const fp3 = captureCliFingerprint(process.execPath, [cliScript], { skipVersionProbe: true });
		const fixedOutcome = await checkChangedCli({
			harness: "opencode",
			fingerprint: fp3,
			iduHome,
			check: async () => {
				canaries += 1;
				return report("2.5.1", fp3.cliBinarySha256 ?? "", false);
			},
			onSafe: (ev) => {
				releaseHarnessQuarantines(ev.harness, { iduHome });
			},
		});
		assert.equal(canaries, 2);
		assert.equal(fixedOutcome?.checks[0]?.state, "ok");
		assert.equal(loadRemediations({ iduHome }).doc.versionQuarantines["opencode@2.5.0"], undefined);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
		rmSync(cliDir, { recursive: true, force: true });
	}
});
