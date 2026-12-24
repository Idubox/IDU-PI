import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	buildHistoricalExperimentalRecords,
	buildSyntheticFixtureScenarios,
	formatReplayReportMarkdown,
	runOfflineReplay,
} from "../src/offline-replay.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("Historical T01/T02/T02b import reproduces audited figures without double-counting and preserves N/D (null)", () => {
	const records = buildHistoricalExperimentalRecords();
	const t01 = records.filter((r) => r.experienceId.startsWith("exp-t01-"));
	const t02 = records.filter((r) => r.experienceId.startsWith("exp-t02-"));
	const t02b = records.filter((r) => r.experienceId.startsWith("exp-t02b-"));

	assert.equal(t01.length, 6);
	assert.equal(t02.length, 3);
	assert.equal(t02b.length, 1);

	const t02A = t02.find((r) => r.experienceId === "exp-t02-armA-codex-stock")!;
	const t02B = t02.find((r) => r.experienceId === "exp-t02-armB-codex-idupi-direct")!;
	const t02C = t02.find((r) => r.experienceId === "exp-t02-armC-codex-idupi-optional")!;
	assert.equal(t02A.consumption.apiEquivalentUsd, 0.385162);
	assert.equal(t02B.consumption.apiEquivalentUsd, 0.629238);
	assert.equal(t02C.consumption.apiEquivalentUsd, 1.053014);
	assert.equal(t02A.consumption.meteredCostUsd, null, "subscription run metered cost must stay null");
	assert.equal(t02C.outcome.blockedAttempts, 1);
	assert.equal(t02C.outcome.delegationsCompleted, 0);

	// T02b: reported metered $0, API-eq null (NOT Astra price!), OpenCode quota null (never 0!)
	assert.equal(t02b[0].consumption.meteredCostUsd, 0);
	assert.equal(t02b[0].consumption.apiEquivalentUsd, null);
	assert.equal(t02b[0].consumption.quotaDeltaByAccount["opencode-default"]?.window5hPp, null);
	assert.equal(t02b[0].consumption.quotaDeltaByAccount["codex-primary"]?.window5hPp, 0);

	// T01 Arm 1 quota delta preserved as null (N/D)
	const t01Arm1 = t01.find((r) => r.experienceId === "exp-t01-arm1-codex-stock")!;
	assert.equal(t01Arm1.consumption.quotaDeltaByAccount["codex-primary"]?.window5hPp, null);
});

test("Offline replay separates real experimental runs from synthetic fixtures, marks unobserved counterfactuals when chosen, and verifies all 14 synthetic scenarios with expected decisions", () => {
	const report = runOfflineReplay({ dataset: "all" });

	assert.match(report.scientificDisclaimer, /unobserved_counterfactual/);
	assert.ok(report.experimentalBlock);
	assert.ok(report.syntheticBlock);
	assert.equal(report.experimentalBlock.datasetKind, "real_experimental");
	assert.equal(report.syntheticBlock.datasetKind, "synthetic_fixture");
	assert.equal(report.localBlock, null, "`all` never reads the user's local records");

	// T02 under v0.3 rules (preferFree=false by default): T02b's free route has metered $0 but
	// apiEquivalentUsd=null (unknown) and quota delta unknown, so it is NOT treated as cheaper
	// than known-cost routes; it is eligible but ranked after known-cost candidates. Among the
	// observed T02 arms with known API equivalent + quota delta, Arm A has the lowest score
	// (0.385162 + 3*0.25 + 0.002*37.1), so the advisor chooses the observed Arm A (not the
	// unobserved T02b counterfactual). The old expectation (picking T02b as unobserved) was a
	// direct consequence of treating unknown as zero and must change with the rules.
	const t02Rec = report.experimentalBlock.recommendations["EXP-T02-contracts-4mod"];
	assert.equal(t02Rec.recommendedRoute, "R1_SINGLE_EXECUTOR");
	assert.equal(t02Rec.selectedCandidateId, "t02-armA-codex-stock");
	const t02bEval = t02Rec.alternatives.find((a) => a.candidateId === "t02b-work3-free-delegated-counterfactual")!;
	assert.equal(t02bEval.eligible, true);
	assert.equal(t02bEval.score, null, "unknown API equivalent/quota delta keeps score null, never 0");
	assert.ok(t02bEval.warnings.some((w) => /apiEquivalentUsd/.test(w)));
	const t02AdvisorCell = report.experimentalBlock.cells.find(
		(c) => c.scenarioId === "EXP-T02-contracts-4mod" && c.strategy === "advisor_4route",
	)!;
	assert.equal(t02AdvisorCell.epistemicStatus, "observed");
	assert.equal(t02AdvisorCell.verifiedCompletion, true);

	// Every synthetic fixture asserts its declared expected decision (all 14, deterministic).
	const synRecs = report.syntheticBlock.recommendations;
	const syntheticScenarios = buildSyntheticFixtureScenarios();
	assert.equal(syntheticScenarios.length, 14);
	for (const sc of syntheticScenarios) {
		assert.ok(sc.scenarioId.startsWith("SYN-"));
		assert.ok(sc.title.startsWith("[Synthetic]"));
		assert.ok(sc.expectedDecision, `${sc.scenarioId} must declare expectedDecision`);
		const rec = synRecs[sc.scenarioId];
		assert.ok(rec, `missing recommendation for ${sc.scenarioId}`);
		assert.equal(rec.recommendedRoute, sc.expectedDecision!.recommendedRoute, sc.scenarioId);
		assert.equal(rec.selectedCandidateId, sc.expectedDecision!.selectedCandidateId, sc.scenarioId);
	}

	// New scenarios assert specific gate/decision reasons too.
	assert.ok(
		synRecs["SYN-06-account-exhausted-without-declared-delta"].alternatives
			.find((a) => a.candidateId === "syn6-r1-parent-no-delta")!
			.violations.some((v) => v.code === "QUOTA_EXHAUSTED_OR_BELOW_RESERVE"),
	);
	assert.ok(
		synRecs["SYN-07-route-unavailable"].alternatives
			.find((a) => a.candidateId === "syn7-r2-unavailable")!
			.violations.some((v) => v.code === "ROUTE_UNAVAILABLE"),
	);
	assert.ok(
		synRecs["SYN-08-required-resource-missing"].alternatives
			.find((a) => a.candidateId === "syn8-r2-missing-browser")!
			.violations.some((v) => v.code === "CAPABILITY_MISSING_RESOURCE"),
	);
	assert.ok(
		synRecs["SYN-09-unknown-reserve-mandatory-abstains"].alternatives[0].violations.some(
			(v) => v.code === "QUOTA_UNKNOWN_FAIL_CLOSED",
		),
	);
	assert.ok(
		synRecs["SYN-10-parent-redo-reverses-to-direct"].alternatives
			.find((a) => a.candidateId === "syn10-r2-delegated-failed")!
			.violations.some((v) => v.code === "QUALITY_BELOW_BAR"),
	);
	const syn11Free = synRecs["SYN-11-free-unknown-equivalent-not-favoured"].alternatives.find(
		(a) => a.candidateId === "syn11-r2-free-unknown",
	)!;
	assert.equal(syn11Free.eligible, true);
	assert.equal(syn11Free.score, null);
	assert.ok(syn11Free.warnings.some((w) => w.includes("apiEquivalentUsd")));
	assert.equal(synRecs["SYN-12-every-route-exhausted-abstains"].recommendedRoute, "R3_ABSTAIN");
	assert.equal(synRecs["SYN-13-small-lookup-same-quality-direct"].recommendedRoute, "R1_SINGLE_EXECUTOR");
	assert.equal(synRecs["SYN-14-large-job-delegates-protects-reserve"].recommendedRoute, "R2_COMPOSITE_DELEGATE");

	// Report per strategy: same tasks/budget, separated spend columns, cost/verified task, failures split, baseline breaks.
	for (const block of [report.experimentalBlock, report.syntheticBlock]) {
		for (const strat of ["fixed_direct", "current_dispatch", "advisor_4route"] as const) {
			const s = block.summaries[strat];
			assert.equal(s.sampleSize, block.scenarioCount);
			assert.equal(s.observedCoverage + s.simulatedCoverage + s.unknownCoverage, s.sampleSize);
			assert.ok("distinctVerifiedTasks" in s);
			assert.ok("firstAttemptSuccesses" in s && "firstAttemptSuccessRate" in s);
			assert.ok("totalElapsedMsKnown" in s && "missingElapsedCount" in s);
			assert.ok("totalBlockingMsKnown" in s && "missingBlockingCount" in s);
			assert.ok("retriesTotal" in s);
			assert.ok("reviewEffortUsdKnown" in s && "coordinationCostUsdKnown" in s);
			assert.ok("totalMeteredCostUsdKnown" in s && "totalApiEquivalentUsdKnown" in s && "quotaByAccount" in s);
			assert.ok("meteredCostPerVerifiedTaskUsd" in s && "apiEquivalentCostPerVerifiedTaskUsd" in s);
			assert.ok(s.failures && typeof s.failures.infrastructure === "number");
			assert.ok(s.failures && typeof s.failures.incomplete === "number");
			assert.ok(s.failures && typeof s.failures.quality === "number");
			assert.ok(typeof s.limitsBrokenCount === "number");
		}
	}
	// Baselines that break the same limits the advice respects are reported (SYN-03/05/06/14 direct or current).
	assert.ok(report.syntheticBlock.summaries.fixed_direct.limitsBrokenCount > 0);
	assert.ok(report.syntheticBlock.summaries.fixed_direct.limitsBrokenCodes.includes("QUOTA_EXHAUSTED_OR_BELOW_RESERVE"));
	assert.ok(report.syntheticBlock.summaries.current_dispatch.limitsBrokenCount > 0);
	// Failures split: SYN-10 quality failure, SYN-05/12 infra blocked attempts.
	assert.ok(report.syntheticBlock.summaries.current_dispatch.failures.quality > 0);
	assert.ok(report.syntheticBlock.summaries.current_dispatch.failures.infrastructure > 0);
	// Cost per verified task is null when no verified task, computed otherwise.
	const synAdvice = report.syntheticBlock.summaries.advisor_4route;
	assert.equal(synAdvice.distinctVerifiedTasks > 0, true);
	assert.ok(synAdvice.apiEquivalentCostPerVerifiedTaskUsd !== null);

	// Subtractive proposals from real observed records detect unused components (e.g. T02 Arm C delegation-slot-policy, T01 Arm 4 idu-pi-overlay)
	assert.ok(report.subtractiveProposals.length > 0);
	assert.ok(
		report.subtractiveProposals.some((p) => p.componentName === "delegation-slot-policy"),
		"T02 Arm C unused delegation policy should be surfaced for controlled ablation",
	);
	assert.ok(
		!report.subtractiveProposals.some((p) => p.componentName === "external_hidden_grader"),
		"mandatory controls must never appear in subtractive proposals",
	);

	const md = formatReplayReportMarkdown(report);
	assert.match(md, /Real Experimental Evidence/);
	assert.match(md, /Synthetic Policy Verification Fixtures/);
	assert.match(md, /unobserved_counterfactual/);
	assert.match(md, /Quota by account/);
	assert.match(md, /Cost\/verified task/);
	assert.match(md, /Baseline limit breaks/);
	assert.match(md, /Baseline limits broken/);
	assert.match(md, /Failures infra\/inc\/qual/);
});

test("CLI opt-in commands `idu-pi advise` and `idu-pi replay` run offline at $0 with zero worker spawns or sessions", () => {
	const sb = mkdtempSync(join(tmpdir(), "idu-advise-replay-cli-"));
	try {
		const cliEntry = join(REPO_ROOT, "dist", "src", "cli.js");
		const env = { ...process.env, IDU_HOME: sb };

		for (const argv of [
			["advise", "--help"],
			["replay", "--help"],
			["advise", "--scenario", "SYN-01-lookup-r0-direct-tool", "--json"],
			["replay", "--dataset", "all", "--json"],
		]) {
			const res = spawnSync(process.execPath, [cliEntry, ...argv], {
				encoding: "utf8",
				env,
				timeout: 15_000,
				windowsHide: true,
			});
			assert.equal(res.status, 0, `${argv.join(" ")} failed: ${res.stderr}`);
			if (argv.includes("--json")) {
				const parsed = JSON.parse(res.stdout);
				assert.ok(parsed && typeof parsed === "object");
			}
		}

		// Also test external --input JSON payload (standalone PODA control-plane usage)
		const customInputPath = join(sb, "poda-input.json");
		writeFileSync(
			customInputPath,
			JSON.stringify({
				task: {
					taskId: "poda-ext-1",
					description: "Check callers",
					taskClass: "lookup",
					dataClass: "D1",
					requiresWrite: false,
					divisible: false,
					canResolveWithDirectTool: true,
				},
				accounts: {},
				candidates: [],
			}),
			"utf8",
		);
		const extRes = spawnSync(process.execPath, [cliEntry, "advise", "--input", customInputPath, "--json"], {
			encoding: "utf8",
			env,
			timeout: 15_000,
			windowsHide: true,
		});
		assert.equal(extRes.status, 0, extRes.stderr);
		const extParsed = JSON.parse(extRes.stdout);
		assert.equal(extParsed.recommendedRoute, "R3_ABSTAIN");

		// Zero sessions or worker logs created
		const sessionsDir = join(sb, "sessions");
		const logsDir = join(sb, "logs");
		assert.deepEqual(existsSync(sessionsDir) ? readdirSync(sessionsDir) : [], []);
		assert.deepEqual(existsSync(logsDir) ? readdirSync(logsDir) : [], []);
	} finally {
		rmSync(sb, { recursive: true, force: true });
	}
});
