import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evaluatePromotionRegressions, executeVerifiedRollback } from "../src/optimizer/rollback.js";
import { applyOptimization } from "../src/optimizer/runner.js";
import type { OptimizeRunResult } from "../src/optimizer/types.js";

function writeSession(sessionsDir: string, rec: Record<string, unknown>): void {
	writeFileSync(join(sessionsDir, `${rec.runId}.json`), JSON.stringify(rec), "utf8");
}

test("day-7 spike of provider_or_account quota failures and Windows host_os errors does NOT trigger optimizer rollback", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rollback-alias-"));
	try {
		const optDir = join(iduHome, "optimize");
		const sessionsDir = join(iduHome, "sessions");
		mkdirSync(optDir, { recursive: true });
		mkdirSync(sessionsDir, { recursive: true });

		const backupPath = join(iduHome, "profiles.json.bak-1");
		writeFileSync(backupPath, JSON.stringify({ profiles: {} }), "utf8");

		const promotedAt = Date.parse("2026-12-01T12:00:00.000Z");
		const day7 = promotedAt + 7 * 24 * 60 * 60 * 1000;

		writeFileSync(
			join(optDir, "cooldowns.json"),
			JSON.stringify({
				schemaVersion: 1,
				entries: {
					"default::work-1": {
						appliedAt: new Date(promotedAt).toISOString(),
						fleetName: "default",
						runId: "opt-1",
						harness: "opencode",
						model: "deepseek-v4-flash",
						backupPath,
					},
				},
			}),
			"utf8",
		);

		// Pre-promotion: 4 clean completions
		for (let i = 0; i < 4; i++) {
			writeSession(sessionsDir, {
				runId: `pre-${i}`,
				request: { profile: "work-1" },
				status: "completed",
				completedAt: new Date(promotedAt - (i + 1) * 3600_000).toISOString(),
			});
		}
		// Post-promotion: 3 clean completions + 6 day-7 quota/auth failures + 2 Windows Defender EPERM failures
		for (let i = 0; i < 3; i++) {
			writeSession(sessionsDir, {
				runId: `post-ok-${i}`,
				request: { profile: "work-1" },
				status: "completed",
				completedAt: new Date(promotedAt + (i + 1) * 3600_000).toISOString(),
			});
		}
		for (let i = 0; i < 6; i++) {
			writeSession(sessionsDir, {
				runId: `post-quota-${i}`,
				request: { profile: "work-1" },
				status: "failed",
				errorClass: "QUOTA_EXHAUSTED",
				failureOrigin: "provider_or_account",
				completedAt: new Date(day7 + i * 60_000).toISOString(),
			});
		}
		for (let i = 0; i < 2; i++) {
			writeSession(sessionsDir, {
				runId: `post-win-${i}`,
				request: { profile: "work-1" },
				status: "failed",
				errorClass: "HOST_WINDOWS_FS_OR_DEFENDER",
				failureOrigin: "host_os",
				completedAt: new Date(day7 + 600_000 + i * 60_000).toISOString(),
			});
		}

		const evals = evaluatePromotionRegressions({
			iduHome,
			nowMs: day7 + 3600_000,
			minPostRuns: 3,
		});
		assert.equal(evals.length, 1);
		assert.equal(evals[0].postWindow.excludedNoise, 8, "quota + Windows host_os errors must be excluded");
		assert.equal(evals[0].postWindow.total, 3);
		assert.equal(evals[0].postWindow.failures, 0);
		assert.equal(evals[0].regressed, false, "day-7 quota spike must NEVER trigger optimizer rollback");
		assert.equal(evals[0].canRollback, false);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("genuine post-promotion regression detects missing backup safely, executes verified rollback, records decision, and blocks re-promotion ping-pong", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rollback-real-"));
	try {
		const optDir = join(iduHome, "optimize");
		const sessionsDir = join(iduHome, "sessions");
		mkdirSync(optDir, { recursive: true });
		mkdirSync(sessionsDir, { recursive: true });

		const profilesPath = join(iduHome, "profiles.json");
		const backupPath = join(iduHome, "profiles.json.bak-original");
		const oldProfiles = {
			profiles: {
				"work-1": { harness: "pi", provider: "nan", model: "deepseek-v4-flash", permissions: "workspace" },
			},
		};
		const promotedProfiles = {
			profiles: {
				"work-1": { harness: "commandcode", model: "xiaomi/mimo-v2.6-pro", permissions: "workspace" },
			},
		};
		writeFileSync(backupPath, JSON.stringify(oldProfiles, null, 2), "utf8");
		writeFileSync(profilesPath, JSON.stringify(promotedProfiles, null, 2), "utf8");

		// Relative to now: the re-promotion check reads the real clock, and a fixed date let the 14-day suppression expire.
		const promotedAt = Date.now() - 2 * 86_400_000;
		writeFileSync(
			join(optDir, "cooldowns.json"),
			JSON.stringify({
				schemaVersion: 1,
				entries: {
					"default::work-1": {
						appliedAt: new Date(promotedAt).toISOString(),
						fleetName: "default",
						runId: "opt-reg",
						harness: "commandcode",
						model: "xiaomi/mimo-v2.6-pro",
						backupPath,
						previousHarness: "pi",
						previousModel: "deepseek-v4-flash",
					},
				},
			}),
			"utf8",
		);

		// Pre: 5/5 clean; Post: 3/4 failed with cli_protocol anomalies
		for (let i = 0; i < 5; i++) {
			writeSession(sessionsDir, {
				runId: `pre-${i}`,
				request: { profile: "work-1" },
				status: "completed",
				completedAt: new Date(promotedAt - (i + 1) * 3600_000).toISOString(),
			});
		}
		writeSession(sessionsDir, {
			runId: "post-ok",
			request: { profile: "work-1" },
			status: "completed",
			completedAt: new Date(promotedAt + 1000).toISOString(),
		});
		for (let i = 0; i < 3; i++) {
			writeSession(sessionsDir, {
				runId: `post-bad-${i}`,
				request: { profile: "work-1" },
				status: "failed",
				errorClass: "MALFORMED_TOOL_CALL_TEXT",
				failureOrigin: "cli_protocol",
				completedAt: new Date(promotedAt + (i + 2) * 1000).toISOString(),
			});
		}

		const evals = evaluatePromotionRegressions({
			iduHome,
			nowMs: promotedAt + 3600_000,
			minPostRuns: 3,
		});
		assert.equal(evals[0].regressed, true);
		assert.equal(evals[0].backupExists, true);
		assert.equal(evals[0].canRollback, true);

		// Execute verified 1-command rollback
		const rb = executeVerifiedRollback({
			cooldownKey: "default::work-1",
			profilesPath,
			iduHome,
			nowMs: promotedAt + 3600_000,
		});
		assert.equal(rb.ok, true);
		assert.ok(rb.suppressedUntil);
		const restored = JSON.parse(readFileSync(profilesPath, "utf8"));
		assert.equal(restored.profiles["work-1"].harness, "pi", "profiles.json must be restored from backupPath");

		// Decision ledger inside temp iduHome recorded the rollback
		const ledgerRaw = readFileSync(join(iduHome, "decisions.jsonl"), "utf8");
		assert.match(ledgerRaw, /optimizer_promotion_rolled_back/);

		// Anti ping-pong: trying to re-promote work-1 immediately (even with cooldownMs=0) is blocked by suppressedUntil
		const fakeRun: OptimizeRunResult = {
			schemaVersion: 1,
			runId: "opt-pingpong",
			executedAt: new Date().toISOString(),
			proposalGeneratedAt: new Date().toISOString(),
			fleetName: "default",
			userConfigUntouched: true,
			outcomes: [],
			warnings: [],
			recommendations: [
				{
					profileName: "work-1",
					role: "work",
					current: { harness: "pi", model: "deepseek-v4-flash" },
					recommended: {
						harness: "commandcode",
						model: "xiaomi/mimo-v2.6-pro",
						description: "retry",
					},
					action: "update",
					applyAllowed: true,
					reason: "test",
				},
			],
		};
		const applyRes = applyOptimization({
			fleet: "default",
			runResult: fakeRun,
			optimizeDir: optDir,
			profilesPath,
			cooldownMs: 0,
		});
		assert.equal(applyRes.updatedProfiles.length, 0, "rolled-back profile must be suppressed against ping-pong re-promotion");
		assert.match(applyRes.skippedProfiles[0].reason, /suppressed after rollback/i);

		// If backupPath was pruned by housekeeping, rollback refuses cleanly
		rmSync(backupPath, { force: true });
		assert.equal(existsSync(backupPath), false);
		const rbMissing = executeVerifiedRollback({
			cooldownKey: "default::work-1",
			profilesPath,
			iduHome,
		});
		assert.equal(rbMissing.ok, false);
		assert.match(rbMissing.reason, /does not exist on disk/i);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});
