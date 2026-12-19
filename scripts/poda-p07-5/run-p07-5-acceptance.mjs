#!/usr/bin/env node
/**
 * PODA P07.5 — integral operational acceptance.
 *
 * Runs every scenario through the real cockpit CLI entry point
 * (`dist/src/cli.js poda mission run`), not through an internal shortcut.
 * Only the generative upstream is fictitious; Docker, Pi, tools, sessions,
 * broker controls, verification, ledger and cleanup are real.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildPodaV01CancellationMission, buildPodaV01DemoMission } from "../../dist/src/poda/p07-5-mission-fixtures.js";

const repoRoot = resolve(process.cwd());
const outRoot = resolve(process.argv.includes("--output") ? process.argv[process.argv.indexOf("--output") + 1] : "poda-runs/p07-5");
const piPackageDir = process.env.PODA_PI_PACKAGE_DIR
	?? join(process.env.APPDATA ?? "", "npm", "node_modules", "@earendil-works", "pi-coding-agent");
const cli = join(repoRoot, "dist", "src", "cli.js");
mkdirSync(outRoot, { recursive: true });
const missionRoot = join(outRoot, "missions");
mkdirSync(missionRoot, { recursive: true });

function git(args, cwd) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function prepareVerifierRepo() {
	const useRepo = process.argv.includes("--temp-verifier-repo") || !existsSync(join(repoRoot, "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"));
	const repo = useRepo ? mkdtempSync(join(tmpdir(), "poda-acceptance-verifier-")) : repoRoot;
	const base = useRepo ? repo : repoRoot;
	if (useRepo) {
		mkdirSync(join(repo, "src", "poda", "verifier"), { recursive: true });
		cpSync(join(repoRoot, "src", "poda", "verifier", "p07-5-candidate-executor.cjs"), join(repo, "src", "poda", "verifier", "p07-5-candidate-executor.cjs"));
		cpSync(join(repoRoot, "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"), join(repo, "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"));
		git(["init", "-q"], repo);
		git(["add", "."], repo);
		git(["-c", "user.name=poda-acceptance", "-c", "user.email=poda@example.invalid", "commit", "-qm", "P07.5 verifier artifacts"], repo);
	}
	return {
		repo,
		sha: git(["rev-parse", "HEAD"], base),
		ref: useRepo ? "poda-p07-5-acceptance-temp" : "poda-p07-5-acceptance-approved",
		candidatePath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
	};
}

function runMissionCli(missionFile, authorize, operator = "operator-acceptance") {
	try {
		const stdout = execFileSync(process.execPath, [
			cli,
			"poda", "mission", "run",
			"--mission", missionFile,
			"--authorize", authorize,
			"--operator", operator,
			"--mission-root", missionRoot,
			"--json",
		], { cwd: repoRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
		return { exitCode: 0, result: JSON.parse(stdout) };
	} catch (err) {
		const stdout = String(err.stdout ?? "");
		const stderr = String(err.stderr ?? "");
		let result = null;
		try { result = JSON.parse(stdout); } catch { result = null; }
		return { exitCode: typeof err.status === "number" ? err.status : 1, result, stdout, stderr };
	}
}

function writeMission(name, spec) {
	const file = join(outRoot, `${name}.mission.json`);
	writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
	return file;
}

const verifier = prepareVerifierRepo();
const common = {
	verifierRepoRoot: verifier.repo,
	approvedRevisionRef: verifier.ref,
	approvedRevisionSha: verifier.sha,
	candidateExecutorArtifactPath: verifier.candidatePath,
	evaluatorArtifactPath: verifier.evaluatorPath,
	piPackageDir,
	operatorId: "operator-acceptance",
	authorizationReference: "P07.5-ACCEPT-001",
	imageTag: "node:24",
};

const e2eSpec = buildPodaV01DemoMission({ ...common, missionId: "poda-p07-5-acceptance-e2e" });
const e2eFile = writeMission("e2e", e2eSpec);
const e2e = runMissionCli(e2eFile, common.authorizationReference);

const unauthorizedSpec = buildPodaV01DemoMission({ ...common, missionId: "poda-p07-5-acceptance-unauthorized" });
const unauthorizedFile = writeMission("unauthorized", unauthorizedSpec);
const unauthorized = runMissionCli(unauthorizedFile, "WRONG-AUTHORIZATION");

const overBudgetSpec = buildPodaV01DemoMission({
	...common,
	missionId: "poda-p07-5-acceptance-overbudget",
	budgetOverride: { maxTurns: 1, maxGenerativeProcesses: 1, maxGrossTokens: 100, maxNewTokens: 100 },
	turnsOverride: [{ prompt: "Intentional over-budget acceptance scenario." }],
});
const overBudgetFile = writeMission("overbudget", overBudgetSpec);
const overBudget = runMissionCli(overBudgetFile, common.authorizationReference);

const cancelSpec = buildPodaV01CancellationMission({ ...common, missionId: "poda-p07-5-acceptance-cancel", cancelMode: "stream" });
const cancelFile = writeMission("cancel-stream", cancelSpec);
const cancelled = runMissionCli(cancelFile, common.authorizationReference);

const cancelBashSpec = buildPodaV01CancellationMission({ ...common, missionId: "poda-p07-5-acceptance-cancel-bash", cancelMode: "bash" });
const cancelBashFile = writeMission("cancel-bash", cancelBashSpec);
const cancelledBash = runMissionCli(cancelBashFile, common.authorizationReference);

const deadlineSpec = buildPodaV01DemoMission({
	...common,
	missionId: "poda-p07-5-acceptance-deadline",
	budgetOverride: { maxTurns: 1, maxGenerativeProcesses: 1, maxWallClockMs: 2500, maxGrossTokens: 5000, maxNewTokens: 4000 },
	turnsOverride: [{ prompt: "Deadline acceptance scenario." }],
});
const deadlineFile = writeMission("deadline", deadlineSpec);
const deadline = runMissionCli(deadlineFile, common.authorizationReference);

function readResult(scenario) {
	if (scenario.result?.missionDir) {
		const path = join(scenario.result.missionDir, "mission-result.json");
		if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
	}
	return scenario.result;
}

const e2eResult = readResult(e2e);
const cancelledResult = readResult(cancelled);
const cancelledBashResult = readResult(cancelledBash);
const deadlineResult = readResult(deadline);
const overBudgetResult = readResult(overBudget);
const unauthorizedResult = readResult(unauthorized);

const checks = {
	e2e_completed: e2e.exitCode === 0 && e2eResult?.status === "completed",
	e2e_two_turns: e2eResult?.turns?.length === 2,
	e2e_session_recovered: e2eResult?.memory?.secondTurnSessionRecovered === true,
	e2e_verification_passed: e2eResult?.verification?.passed === true,
	e2e_pellizco_passed: e2eResult?.pellizco?.status === "independent_verdict_pass",
	e2e_real_pi_in_docker:
		e2eResult?.containers?.length === 2 &&
		e2eResult.containers.every((container) =>
			container.before?.mounts?.some((mount) => mount.destination === "/opt/pi" && mount.readOnly) &&
			container.before?.user === "1000:1000" &&
			container.before?.readonlyRootfs === true),
	e2e_workspace_tool_effect: e2eResult?.turns?.[0]?.changedFiles?.includes("observer-output.txt") === true,
	e2e_broker_limits:
		e2eResult?.broker?.requests?.length === 3 &&
		e2eResult.broker.requests.every((record) => record.providerCredentialUsedByBrokerOnly === true),
	e2e_zero_external_inference:
		e2eResult?.broker?.realProviderCalls === 0 &&
		e2eResult?.isolation?.externalInferenceCalls === 0,
	e2e_zero_real_credentials:
		e2eResult?.isolation?.realCredentialsInWorker === false,
	e2e_zero_host_fallback:
		e2eResult?.isolation?.hostFallbackUsed === false &&
		e2eResult?.containers?.every((container) => container.hostFallbackUsed === false),
	e2e_docker_inspected: e2eResult?.isolation?.dockerInspectedPerTurn === true,
	e2e_pi_package_bounded_read_only: e2eResult?.isolation?.piPackageMountedReadOnly === true,
	e2e_memory_isolated:
		e2eResult?.memory?.mountedReadOnly === true &&
		e2eResult?.memory?.controllerOwnedWrites === true &&
		(e2eResult?.memory?.workerProposalCount ?? 0) > 0,
	e2e_ledger_accumulated: (e2eResult?.ledger?.usage?.grossTokens ?? 0) > 0 && e2eResult?.ledger?.capViolations?.length === 0,
	e2e_cleanup: e2eResult?.isolation?.leftoversFound === false &&
		e2eResult?.containers?.every((container) => container.containerRemoved === true),
	e2e_journal: existsSync(join(e2eResult?.missionDir ?? "", "journal.jsonl")),
	unauthorized_rejected:
		unauthorized.exitCode === 2 &&
		unauthorizedResult?.status === "rejected" &&
		unauthorizedResult?.dockerUsed === false,
	overbudget_rejected:
		overBudget.exitCode === 1 &&
		overBudgetResult?.status === "failed" &&
		overBudgetResult?.broker?.requests?.some((record) => record.status === "rejected" && record.reason === "budget_exceeded"),
	overbudget_no_fallback: overBudgetResult?.broker?.realProviderCalls === 0,
	cancel_stream_interrupted:
		cancelled.exitCode === 1 &&
		cancelledResult?.status === "cancelled" &&
		cancelledResult?.broker?.requests?.some((record) => record.status === "cancelled" && record.settlement === "conservative_reservation_charge"),
	cancel_token_revoked: cancelledResult?.broker?.tokenRevocationEvidence?.status === 401,
	cancel_partial_accounting: (cancelledResult?.ledger?.usage?.grossTokens ?? 0) > 0,
	cancel_cleanup:
		cancelledResult?.containers?.every((container) => container.containerRemoved && container.dockerTopAfterStopFailed) === true,
	cancel_bash_descendant_terminated:
		cancelledBash.exitCode === 1 &&
		cancelledBashResult?.status === "cancelled" &&
		cancelledBashResult?.containers?.some((container) =>
			container.toolEvents?.some((tool) => tool.toolName === "bash")) === true &&
		cancelledBashResult?.containers?.every((container) => container.containerRemoved && container.dockerTopAfterStopFailed) === true,
	deadline_aborted:
		deadline.exitCode === 1 &&
		deadlineResult?.status === "cancelled" &&
		deadlineResult?.reasons?.some((reason) => /deadline/.test(reason)),
	deadline_token_revoked: deadlineResult?.broker?.tokenRevocationEvidence?.status === 401,
};

const report = {
	schemaVersion: 1,
	generatedAt: new Date().toISOString(),
	entryPoint: "idu-pi poda mission run (dist/src/cli.js poda mission run)",
	upstream: "fictitious_scripted_only",
	verifier: {
		repo: verifier.repo,
		approvedRevisionRef: verifier.ref,
		approvedRevisionSha: verifier.sha,
	},
	scenarios: {
		e2e: { exitCode: e2e.exitCode, missionFile: e2eFile, result: e2eResult },
		unauthorized: { exitCode: unauthorized.exitCode, missionFile: unauthorizedFile, result: unauthorizedResult },
		overbudget: { exitCode: overBudget.exitCode, missionFile: overBudgetFile, result: overBudgetResult },
		cancelStream: { exitCode: cancelled.exitCode, missionFile: cancelFile, result: cancelledResult },
		cancelBash: { exitCode: cancelledBash.exitCode, missionFile: cancelBashFile, result: cancelledBashResult },
		deadline: { exitCode: deadline.exitCode, missionFile: deadlineFile, result: deadlineResult },
	},
	checks,
	passed: Object.values(checks).every(Boolean),
};
const reportPath = join(outRoot, "acceptance-report.json");
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
const lines = [
	`PODA P07.5 integral acceptance: ${report.passed ? "PASS" : "FAIL"}`,
	`  entry point: ${report.entryPoint}`,
	`  verifier revision: ${verifier.sha} (${verifier.ref})`,
	...Object.entries(checks).map(([name, ok]) => `  ${ok ? "ok" : "FAIL"} ${name}`),
	`  report: ${reportPath}`,
];
writeFileSync(join(outRoot, "acceptance-report.txt"), `${lines.join("\n")}\n`, "utf8");
console.log(lines.join("\n"));
process.exit(report.passed ? 0 : 1);
