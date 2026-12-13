import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	buildHistoricalExperimentalRecords,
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

test("Offline replay separates real experimental runs from synthetic fixtures, marks unobserved counterfactuals, and verifies all 5 synthetic scenarios", () => {
	const report = runOfflineReplay({ dataset: "all" });

	assert.match(report.scientificDisclaimer, /unobserved_counterfactual/);
	assert.ok(report.experimentalBlock);
	assert.ok(report.syntheticBlock);
	assert.equal(report.experimentalBlock.datasetKind, "real_experimental");
	assert.equal(report.syntheticBlock.datasetKind, "synthetic_fixture");

	// Real experimental T02: advisor picks T02b free counterfactual on D0, which MUST be tagged unobserved_counterfactual (not counted as verified completion!)
	const t02AdvisorCell = report.experimentalBlock.cells.find(
		(c) => c.scenarioId === "EXP-T02-contracts-4mod" && c.strategy === "advisor_4route",
	)!;
	assert.equal(t02AdvisorCell.epistemicStatus, "unobserved_counterfactual");
	assert.equal(t02AdvisorCell.verifiedCompletion, null, "unobserved counterfactual must not claim a verified completion");

	// Synthetic fixtures: all 4 routes (R0, R1, R2, R3) + rework reversal verified
	const synRecs = report.syntheticBlock.recommendations;
	assert.equal(synRecs["SYN-01-lookup-r0-direct-tool"].recommendedRoute, "R0_DIRECT_TOOL");
	assert.equal(synRecs["SYN-01-lookup-r0-direct-tool"].recommendedMechanism, "local_cli");

	assert.equal(synRecs["SYN-02-small-edit-review-overhead"].recommendedRoute, "R1_SINGLE_EXECUTOR");
	assert.equal(synRecs["SYN-02-small-edit-review-overhead"].selectedCandidateId, "syn2-r1-direct-stock");

	assert.equal(synRecs["SYN-03-private-zdr-protects-quota"].recommendedRoute, "R2_COMPOSITE_DELEGATE");
	assert.equal(synRecs["SYN-03-private-zdr-protects-quota"].selectedCandidateId, "syn3-r2-paid-lowcost-zdr");

	assert.equal(synRecs["SYN-04-rework-reverses-delegation"].recommendedRoute, "R1_SINGLE_EXECUTOR");
	assert.equal(synRecs["SYN-04-rework-reverses-delegation"].selectedCandidateId, "syn4-r1-direct-strong");

	assert.equal(synRecs["SYN-05-abstain-hard-limits"].recommendedRoute, "R3_ABSTAIN");
	assert.equal(synRecs["SYN-05-abstain-hard-limits"].selectedCandidateId, null);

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
