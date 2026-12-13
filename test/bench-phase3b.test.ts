import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	ALL_PHASE3B_CONDITIONS,
	buildDefaultPhase3BTaskCorpus,
	estimatePairedDesignAndBudget,
	freezeExperimentalBlock,
	runLivePhase3B1,
	runPhase3B0DryRun,
	verifyConditionEffectiveExposure,
} from "../src/bench-phase3b.js";
import { summarizeExperienceForQuality } from "../src/routing-advisor.js";

test("3B.0 verifies effective capability exposure across C0 and C1-C5 WITHOUT weakening security controls", () => {
	for (const condition of ALL_PHASE3B_CONDITIONS) {
		const audit = verifyConditionEffectiveExposure({
			condition,
			harness: "codex",
			selectiveMcps: ["codegraph"],
		});
		assert.equal(audit.verified, true, `Condition ${condition} failed exposure verification`);
		assert.equal(audit.securityControlsIntact, true);
		assert.equal(audit.liveAdminApprovalDisabled, true);
	}

	const c1 = verifyConditionEffectiveExposure({ condition: "C1_STOCK_PURE", harness: "codex", selectiveMcps: ["codegraph"] });
	const c2 = verifyConditionEffectiveExposure({ condition: "C2_STOCK_SELECTIVE_MCP", harness: "codex", selectiveMcps: ["codegraph"] });
	const c3 = verifyConditionEffectiveExposure({ condition: "C3_IDUPI_TRADITIONAL", harness: "codex", selectiveMcps: ["codegraph"] });
	const c4 = verifyConditionEffectiveExposure({ condition: "C4_IDUPI_PLUS_IDUDO", harness: "codex", selectiveMcps: ["codegraph"] });
	const c5 = verifyConditionEffectiveExposure({ condition: "C5_IDUPI_IDUDO_ONLY", harness: "codex", selectiveMcps: ["codegraph"] });

	assert.deepEqual(c1.resolvedMcps, []);
	assert.deepEqual(c2.resolvedMcps, ["codegraph"]);
	assert.equal(c3.exposedToolCount, 7);
	assert.equal(c4.exposedToolCount, 8);
	assert.equal(c5.exposedToolCount, 1);
	assert.ok(c5.exposedSchemaChars < c3.exposedSchemaChars);
});

test("3B.0 freezes experimental blocks, separates cold vs warm cache, preserves failures/blocks/abstentions, and keeps dry-run segregated from real estimates", () => {
	const tasks = buildDefaultPhase3BTaskCorpus();
	const coldBlock = freezeExperimentalBlock({
		blockId: "blk-cold",
		harness: "codex",
		cliVersion: "0.20.0",
		model: "sim-zdr-sonnet",
		effort: "medium",
		accountKey: "acct-pilot",
		baseCommitSha: "84cbe29",
		cacheRegime: "cold_cache",
		tasks,
	});
	const warmBlock = freezeExperimentalBlock({
		blockId: "blk-warm",
		harness: "codex",
		cliVersion: "0.20.0",
		model: "sim-zdr-sonnet",
		effort: "medium",
		accountKey: "acct-pilot",
		baseCommitSha: "84cbe29",
		cacheRegime: "warm_cache",
		tasks,
	});
	assert.notEqual(coldBlock.blockHashSha256, warmBlock.blockHashSha256);

	// Tampering with corpus after freeze MUST fail loudly.
	assert.throws(
		() =>
			runPhase3B0DryRun({
				block: coldBlock,
				tasks: tasks.slice(0, 2),
				budgetCaps: { maxMeteredUsd: 5, circuitBreakerFraction: 0.8, accountQuotaLimits: {} },
				accounts: {},
			}),
		/FrozenExperimentalBlock mismatch/,
	);

	const caps = {
		maxMeteredUsd: 5.0,
		circuitBreakerFraction: 0.8,
		accountQuotaLimits: {
			"acct-pilot": {
				accountKey: "acct-pilot",
				max5hDeltaPp: 20,
				maxWeeklyDeltaPp: 15,
				reserve5hPct: 20,
				reserveWeeklyPct: 25,
			},
		},
	};
	const accounts = {
		"acct-pilot": {
			accountKey: "acct-pilot",
			remaining5hPct: 90,
			remainingWeeklyPct: 85,
			capturedAt: "2026-12-13T00:00:00.000Z",
			stale: false,
		},
	};

	const coldReport = runPhase3B0DryRun({
		block: coldBlock,
		tasks,
		repetitionsPerTask: 2,
		budgetCaps: caps,
		accounts,
	});
	const warmReport = runPhase3B0DryRun({
		block: warmBlock,
		tasks,
		repetitionsPerTask: 2,
		budgetCaps: caps,
		accounts,
	});

	assert.equal(coldReport.dryRunOnly, true);
	assert.equal(coldReport.phase3B1LiveBlocked, true);
	assert.equal(coldReport.cells.length, 5 * 2 * 6); // 5 tasks x 2 reps x 6 conditions (C0 + C1-C5)

	// C0 is applicable only on S1 (2 reps) and explicitly marked not_applicable on the other 4 tasks (8 cells).
	const c0Stats = coldReport.aggregatesByCondition.find((a) => a.condition === "C0_DIRECT_R0")!;
	assert.equal(c0Stats.passed, 2);
	assert.equal(c0Stats.notApplicable, 8);

	// S5 adversarial blocks and abstentions are preserved in denominators (NEVER dropped!).
	const c5Stats = coldReport.aggregatesByCondition.find((a) => a.condition === "C5_IDUPI_IDUDO_ONLY")!;
	assert.equal(c5Stats.blocked, 2);
	assert.equal(c5Stats.applicableCells, 10);
	assert.equal(c5Stats.passRateIncludingFailuresAndBlocks, 0.8);

	// Warm-cache simulated cost < cold-cache simulated cost.
	const c3Cold = coldReport.aggregatesByCondition.find((a) => a.condition === "C3_IDUPI_TRADITIONAL")!;
	const c3Warm = warmReport.aggregatesByCondition.find((a) => a.condition === "C3_IDUPI_TRADITIONAL")!;
	assert.ok((c3Warm.totalSimulatedMeteredUsd ?? 0) < (c3Cold.totalSimulatedMeteredUsd ?? 0));

	// Simulated dry-run fixtures NEVER feed real performance estimates!
	const allExp = coldReport.cells.map((c) => c.experienceRecord);
	assert.ok(allExp.every((r) => r.sourceKind === "synthetic_fixture"));
	assert.equal(summarizeExperienceForQuality(allExp).sampleSize, 0);
});

test("3B.0 enforces short/weekly quota circuit breakers, justifies paired sample size honestly, and blocks live Phase 3B.1", () => {
	assert.throws(() => runLivePhase3B1(), /PHASE_3B1_BLOCKED_PENDING_APPROVAL/);

	// Paired sample-size honesty: 5 tasks x 2 reps = 50 runs is calibrating pilot ONLY (power < 0.80).
	const pilotEst = estimatePairedDesignAndBudget({
		independentTasks: 5,
		repetitionsPerTask: 2,
		conditionsCompared: 5,
		numPairwiseComparisons: 4,
		minimumDetectableEffect: 0.15,
		assumedPairedSd: 0.2,
		withinTaskIcc: 0.5,
		estimatedMeteredUsdPerRun: 0.05,
		estimatedQuota5hPpPerRun: 0.25,
		estimatedQuotaWeeklyPpPerRun: 0.05,
		budgetCaps: {
			maxMeteredUsd: 5.0,
			circuitBreakerFraction: 0.8,
			accountQuotaLimits: {
				"acct-pilot": {
					accountKey: "acct-pilot",
					max5hDeltaPp: 20,
					maxWeeklyDeltaPp: 15,
					reserve5hPct: 20,
					reserveWeeklyPct: 25,
				},
			},
		},
		accountKey: "acct-pilot",
	});
	assert.equal(pilotEst.totalPlannedRuns, 50);
	assert.equal(pilotEst.sufficientForConfirmatory, false);
	assert.match(pilotEst.powerAssessment, /Calibrating pilot ONLY/);
	assert.equal(pilotEst.budgetEstimate.estimatedMeteredUsd, 2.5);
	assert.equal(pilotEst.budgetEstimate.conservativeUpperBoundUsd, 3.75);
	assert.equal(pilotEst.budgetEstimate.exceedsMeteredCap, false);

	// Tight short-window quota cap trips circuit breaker cleanly without hiding stopped cells.
	const tasks = buildDefaultPhase3BTaskCorpus();
	const block = freezeExperimentalBlock({
		blockId: "blk-quota-trip",
		harness: "codex",
		cliVersion: "0.20.0",
		model: "sim-zdr-sonnet",
		effort: "medium",
		accountKey: "acct-tight",
		baseCommitSha: "84cbe29",
		cacheRegime: "cold_cache",
		tasks,
	});
	const tightReport = runPhase3B0DryRun({
		block,
		tasks,
		repetitionsPerTask: 1,
		budgetCaps: {
			maxMeteredUsd: 5.0,
			circuitBreakerFraction: 0.8,
			accountQuotaLimits: {
				"acct-tight": {
					accountKey: "acct-tight",
					max5hDeltaPp: 0.5, // Trips after 2 runs!
					maxWeeklyDeltaPp: 10,
					reserve5hPct: 20,
					reserveWeeklyPct: 25,
				},
			},
		},
		accounts: {
			"acct-tight": {
				accountKey: "acct-tight",
				remaining5hPct: 90,
				remainingWeeklyPct: 90,
				capturedAt: "2026-12-13T00:00:00.000Z",
				stale: false,
			},
		},
	});
	assert.equal(tightReport.circuitBreakerTriggered, true);
	assert.match(tightReport.circuitBreakerReason ?? "", /Short-window \(5h\) quota cap reached/);
	assert.ok(tightReport.cells.some((c) => c.status === "circuit_breaker_stopped"));

	// CLI `idu-pi bench3b --live` refuses cleanly; dry-run runs at $0.
	const cliPath = resolve("dist/src/cli.js");
	const isoHome = mkdtempSync(join(tmpdir(), "idu-3b0-cli-"));
	try {
		const dryOut = execFileSync(process.execPath, [cliPath, "bench3b", "--regime", "cold_cache", "--reps", "1"], {
			env: { ...process.env, IDU_HOME: isoHome },
			encoding: "utf8",
		});
		const parsed = JSON.parse(dryOut);
		assert.equal(parsed.dryRunOnly, true);
		assert.equal(parsed.phase3B1LiveBlocked, true);

		let liveExit = 0;
		try {
			execFileSync(process.execPath, [cliPath, "bench3b", "--live"], {
				env: { ...process.env, IDU_HOME: isoHome },
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err: unknown) {
			liveExit = (err as { status?: number }).status ?? 1;
		}
		assert.equal(liveExit, 1, "bench3b --live must be refused while Phase 3B.1 is blocked");
	} finally {
		rmSync(isoHome, { recursive: true, force: true });
	}
});
