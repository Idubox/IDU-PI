#!/usr/bin/env node
/**
 * PODA P07.5 — integral offline economic-continuity rehearsal.
 *
 * Prepares the small inactive economic-continuity probe through the real CLI,
 * then runs one controlled scenario through real Pi + Docker + broker +
 * simulated provider: initial PART_A progress, truncated tool call, controller
 * economic checkpoint transition to a fresh session with mandatory constraints
 * preserved, PART_B/CONTINUITY_OK completion and independent verification.
 * No real provider call, no real authorization, no repository mutation or apply.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildIdentityAsExpected,
	collectPodaBuildIdentity,
} from "../../dist/src/poda/p07-5-build-identity.js";
import { buildPodaLiveActivationTemplate } from "../../dist/src/poda/p07-5-live-readiness.js";
import { buildPodaLiveAuthorization } from "../../dist/src/poda/p07-5-live-authorization.js";
import {
	PODA_ECONOMIC_CONTINUITY_OK_LINE,
	PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE,
	PODA_ECONOMIC_CONTINUITY_PART_B_LINE,
	PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE,
} from "../../dist/src/poda/p07-5-first-mission.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const cliEntry = join(repoRoot, "dist", "src", "cli.js");
const outRoot = resolve(
	process.argv.includes("--output")
		? process.argv[process.argv.indexOf("--output") + 1]
		: join(homedir(), "poda-runs", "p07-5", "economic-continuity-offline"),
);
mkdirSync(outRoot, { recursive: true });
function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}
const buildIdentity = collectPodaBuildIdentity({ repoRoot });
if (buildIdentity.treeStatus !== "clean") {
	throw new Error(`economic-continuity offline rehearsal requires a clean worktree; got ${buildIdentity.treeStatus}`);
}
const expectedBuild = buildIdentityAsExpected(buildIdentity);
const approvedRevision = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const piPackageDir = "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";
const operatorId = "operator-economic-continuity-offline";
const authorizationReference = "P07.5-ECONOMIC-CONTINUITY-OFFLINE";
const canonicalRegistryPath = join(homedir(), ".idu", "poda", "live-authorization-registry.json");
const canonicalRegistryShaBefore = existsSync(canonicalRegistryPath)
	? sha256(readFileSync(canonicalRegistryPath))
	: null;
const repoStatusBefore = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" });

// 1) Real prepare CLI (inactive artifacts, no real authorization).
const preparedDir = join(outRoot, "prepared");
const prepare = spawnSync(
	process.execPath,
	[
		cliEntry,
		"poda", "mission", "prepare-continuity-probe",
		"--approved-revision", approvedRevision,
		"--source", repoRoot,
		"--pi-package", piPackageDir,
		"--operator", operatorId,
		"--authorize", authorizationReference,
		"--output", preparedDir,
		"--json",
	],
	{ cwd: repoRoot, encoding: "utf8", timeout: 120_000, maxBuffer: 32 * 1024 * 1024 },
);
let preparePlan = null;
try { preparePlan = JSON.parse(prepare.stdout); } catch { preparePlan = null; }
const preparedMissionPath = join(preparedDir, "poda-economic-continuity-probe-d0.mission.json");
const preparedSpec = JSON.parse(readFileSync(preparedMissionPath, "utf8"));
const prepareChecks = {
	prepare_exit_0: prepare.status === 0,
	prepare_plan_inactive:
		preparePlan?.status === "prepared_inactive_ready_for_activation" &&
		preparePlan?.futureHumanAuthorizationRequired === true &&
		preparePlan?.notExecuted === true &&
		preparePlan?.approvalPhrase === "APPROVE-ECONOMIC-CONTINUITY-PROBE-BUDGET",
	prepare_reduced_budget_and_context_preservation:
		preparePlan?.budget?.maxTurns === 2 &&
		preparePlan?.budget?.maxGenerativeProcesses === 2 &&
		preparePlan?.budget?.maxGrossTokens === 50000 &&
		preparePlan?.budget?.maxNewTokens === 15000 &&
		preparePlan?.budget?.maxAdditionalUsd === 0 &&
		preparePlan?.progressPreservation?.required === true &&
		preparePlan?.contextAdministration?.enabled === true,
	prepare_work_units_partial_criteria:
		JSON.stringify(preparePlan?.workUnitPlan?.turns?.map((turn) => turn.workUnitId)) ===
			JSON.stringify(["continuity-part-a", "continuity-final"]) &&
		(preparePlan?.workUnitPlan?.turns ?? []).every((turn) => (turn.partialCriteriaIds ?? []).length > 0),
	prepare_fixture_context_reference:
		preparedSpec.workspace?.kind === "fixture" &&
		Buffer.byteLength(preparedSpec.workspace?.initialFiles?.["context-reference.md"] ?? "", "utf8") > 6000 &&
		preparedSpec.workspace?.initialFiles?.["context-reference.md"]?.includes(PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE) &&
		preparedSpec.workspace?.initialFiles?.["context-reference.md"]?.includes(PODA_ECONOMIC_CONTINUITY_OK_LINE) &&
		preparedSpec.contextAdministration?.enabled === true,
	prepare_behavioral_acceptance:
		preparedSpec.verification?.criteria?.commands?.some(
			(command) =>
				command.id === "continuity-final-acceptance" &&
				command.args?.some(
					(arg) =>
						arg.includes("PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_OK") &&
						arg.includes("PART_B behavioral continuation invalid") &&
						arg.includes("CONTINUITY_OK behavioral state invalid"),
				),
		),
	prepare_reasoning_off_profile:
		preparedSpec.executor?.reasoning?.requested?.effort === "off" &&
		preparedSpec.executor?.reasoning?.requested?.wireParameter?.value === "off" &&
		preparedSpec.executor?.reasoning?.requested?.wireParameter?.status === "verified_supported",
};

// 2) Controlled integral scenario through real Pi/Docker/fake provider.
const now = Date.now();
const resetsAt = new Date(now + 4 * 86_400_000).toISOString();
const quotaSnapshot = {
	source: "cmdc",
	harness: "commandcode",
	billingModel: "plan",
	plan: null,
	meters: {
		plan: {
			id: "plan",
			label: "credits",
			windows: {
				"5h": { remainingPercent: 80, resetsAt: null, resetsInSeconds: null, windowSeconds: 18000 },
				week: { remainingPercent: 70, resetsAt, resetsInSeconds: 4 * 86_400, windowSeconds: 604800 },
			},
		},
	},
	capturedAt: new Date(now).toISOString(),
	stale: false,
	unknownReason: null,
};
const fixtureFile = join(outRoot, "offline-fixture.json");
writeFileSync(
	fixtureFile,
	`${JSON.stringify({
		quotaSnapshots: [quotaSnapshot],
		billingGates: [{
			safe: true,
			reason: null,
			remaining5hPct: 80,
			remainingWeeklyPct: 70,
			billing: {
				capturedAt: quotaSnapshot.capturedAt,
				httpStatus: 200,
				purchasedCredits: 0,
				monthlyCredits: 30,
				freeCredits: 0,
				belowThreshold: false,
				windowLimitsLimited: true,
				fiveHourUsed: 2,
				fiveHourCap: 14,
				weeklyUsed: 10,
				weeklyCap: 35,
			},
		}],
	}, null, 2)}\n`,
	"utf8",
);
const missionId = "poda-economic-continuity-offline-scenario";
const spec = JSON.parse(JSON.stringify(preparedSpec));
spec.missionContract.missionId = missionId;
spec.verification.criteria.missionId = missionId;
spec.executor.executorId = "pi-commandcode-deepseek-v4.1-flash-continuity-offline";
spec.upstream = {
	mode: "fake_script",
	script: [
		{
			type: "tool_calls",
			toolCalls: [{ id: "call_read_reference", name: "read", arguments: { path: "context-reference.md" } }],
			usage: { input: 100, cached: 0, output: 20 },
		},
		{
			type: "tool_calls",
			toolCalls: [
				{
					id: "call_write_part_a",
					name: "write",
					arguments: {
						path: "continuity-output.txt",
						content: `${PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE}\n${PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE}\n`,
					},
				},
			],
			usage: { input: 100, cached: 0, output: 20 },
		},
		{
			type: "tool_calls",
			toolCalls: [{ id: "call_truncated_read", name: "read", arguments: { path: "context-reference.md" } }],
			finishReason: "length",
			usage: { input: 60, cached: 0, output: 30 },
		},
		{ type: "message", text: "Attempt 1 preserved PART_A but ended with a truncated tool call.", usage: { input: 80, cached: 0, output: 10 } },
		{
			type: "tool_calls",
			toolCalls: [
				{
					id: "call_write_continuation",
					name: "write",
					arguments: {
						path: "continuity-output.txt",
						content: `${PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE}\n${PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE}\n${PODA_ECONOMIC_CONTINUITY_PART_B_LINE}\n${PODA_ECONOMIC_CONTINUITY_OK_LINE}\n`,
					},
				},
			],
			usage: { input: 120, cached: 0, output: 24 },
		},
		{ type: "message", text: "Checkpoint continuation completed PART_B and CONTINUITY_OK.", usage: { input: 30, cached: 0, output: 8 } },
	],
	cacheSimulated: true,
};
const credential = `FAKE_COMMANDCODE_CREDENTIAL_${randomBytes(8).toString("hex")}`;
const scenarioDir = join(outRoot, "scenario");
const missionRoot = join(mkdtempSync(join(tmpdir(), "poda-continuity-mission-")), "missions");
mkdirSync(scenarioDir, { recursive: true });
const missionFile = join(scenarioDir, "scenario.mission.json");
const missionBytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
writeFileSync(missionFile, missionBytes);
const rawSpecSha256 = sha256(missionBytes);
const runId = `run-continuity-offline-${randomBytes(4).toString("hex")}`;
const activation = buildPodaLiveActivationTemplate({
	missionContract: spec.missionContract,
	policy: null,
	runId,
	operatorId,
	authorizationReference,
	approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
	approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
	verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
	accountLabel: "cc-offline-fake-continuity",
	credentialFingerprintSha256: sha256(credential),
	build: expectedBuild,
	quotaSnapshot,
	activationArtifactSha256: "a".repeat(64),
});
const authorization = buildPodaLiveAuthorization({
	spec,
	activation,
	rawSpecSha256,
	authorizationId: `auth-continuity-${runId}`,
	runId,
	operatorId,
	authorizationReference,
	issuedAt: new Date(now).toISOString(),
	expiresAt: new Date(now + 10 * 60_000).toISOString(),
	build: expectedBuild,
});
const authorizationFile = join(scenarioDir, "scenario.authorization.json");
writeFileSync(authorizationFile, `${JSON.stringify({ schemaVersion: 1, authorization, activation }, null, 2)}\n`, "utf8");
const registryFile = join(scenarioDir, "scenario.registry.json");
const cliRun = spawnSync(
	process.execPath,
	[
		cliEntry,
		"poda", "mission", "run",
		"--mission", missionFile,
		"--authorize", authorizationReference,
		"--operator", operatorId,
		"--authorization-file", authorizationFile,
		"--credential-stdin",
		"--offline-rehearsal",
		"--offline-fixture", fixtureFile,
		"--authorization-registry", registryFile,
		"--mission-root", missionRoot,
		"--json",
	],
	{ cwd: repoRoot, encoding: "utf8", input: `${credential}\n`, timeout: 300_000, maxBuffer: 32 * 1024 * 1024 },
);
let result = null;
try { result = JSON.parse(cliRun.stdout); } catch { result = null; }
const decisions = result?.contextAdministration?.decisions ?? [];
const checkpoints = result?.contextAdministration?.checkpoints ?? [];
const scenarioChecks = {
	run_exit_0: cliRun.status === 0,
	status_completed: result?.status === "completed",
	verification_passed: result?.verification?.passed === true,
	context_admin_continue_then_reduce:
		decisions.length === 2 &&
		decisions[0]?.action === "continue_session" &&
		decisions[1]?.action === "reduce_context" &&
		decisions[1]?.reducedContext?.accepted === true &&
		decisions[1]?.technical?.technicalVersusEconomic === "technically_available_economically_inadmissible",
	checkpoint_preserved_and_handoff_valid:
		checkpoints.length === 1 &&
		checkpoints[0]?.controllerOwnedWrite === true &&
		checkpoints[0]?.memorySource === "local_checkpoint" &&
		checkpoints[0]?.mandatoryInstructionsRetained === true &&
		checkpoints[0]?.handoffCoverageComplete === true &&
		checkpoints[0]?.mandatoryInstructionsRetainedInHandoff === true &&
		typeof checkpoints[0]?.file === "string" &&
		existsSync(checkpoints[0].file) &&
		checkpoints[0]?.limitation?.includes("Engram"),
	fresh_session_transition:
		result?.turns?.length === 2 &&
		result.turns[0]?.nativeSessionId !== result.turns[1]?.nativeSessionId,
	partial_criteria_recorded_separately:
		result?.turns?.[0]?.partialCriteria?.[0]?.passed === true &&
		result?.turns?.[0]?.partialCriteria?.[0]?.note === "partial_unit_criterion_not_final_acceptance" &&
		result?.turns?.[1]?.partialCriteria?.[0]?.passed === true,
	verified_recovery_recorded:
		(result?.causalRecoveryLedger?.errors ?? []).some(
			(error) => error.kind === "truncated_tool_call" && error.status === "recovery_verified",
		) &&
		result?.causalRecoveryLedger?.terminalConditions?.at(-1)?.immediateCause?.kind === "criteria_satisfied",
	no_real_provider_call:
		result?.broker?.realProviderCalls === 0 && result?.isolation?.externalInferenceCalls === 0,
	cleanup_effective:
		result?.isolation?.leftoversFound === false &&
		result?.cleanup?.effective === true &&
		(result?.containers ?? []).every((container) => container.containerRemoved === true),
	no_credential_leak:
		!`${cliRun.stdout}\n${cliRun.stderr}`.includes(credential) &&
		!readFileSync(missionFile, "utf8").includes(credential),
};
const canonicalRegistryShaAfter = existsSync(canonicalRegistryPath)
	? sha256(readFileSync(canonicalRegistryPath))
	: null;
const repoStatusAfter = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" });
const safetyChecks = {
	canonical_authority_registry_untouched: canonicalRegistryShaBefore === canonicalRegistryShaAfter,
	no_repo_mutation_or_auto_apply: repoStatusBefore === repoStatusAfter,
	no_real_authorization_created: !existsSync(join(preparedDir, "bound")),
};
const checks = { ...prepareChecks, ...scenarioChecks, ...safetyChecks };
const passed = Object.values(checks).every(Boolean);
const report = {
	schemaVersion: 1,
	generatedAt: new Date().toISOString(),
	rehearsal: "economic-continuity-offline",
	status: passed ? "PASS" : "FAIL",
	checks,
	scenario: {
		runId,
		missionId,
		status: result?.status ?? null,
		turns: result?.turns?.length ?? 0,
		sessions: (result?.turns ?? []).map((turn) => turn.nativeSessionId),
		decisions: decisions.map((decision) => ({
			action: decision.action,
			technicalVersusEconomic: decision.technical.technicalVersusEconomic,
			admission: decision.economic,
			reducedAccepted: decision.reducedContext?.accepted ?? null,
		})),
		checkpoints,
		partialCriteria: (result?.turns ?? []).map((turn) => ({
			turnNumber: turn.turnNumber,
			partialCriteria: turn.partialCriteria ?? [],
		})),
		causalTerminal: result?.causalRecoveryLedger?.terminalConditions?.at(-1) ?? null,
		causalErrors: (result?.causalRecoveryLedger?.errors ?? []).map((error) => ({
			errorId: error.errorId,
			kind: error.kind,
			status: error.status,
		})),
		verificationPassed: result?.verification?.passed ?? false,
	},
	outputDir: outRoot,
	missionRoot,
};
const reportPath = join(outRoot, "economic-continuity-offline-report.json");
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log("PODA economic-continuity offline rehearsal:", passed ? "PASS" : "FAIL");
for (const [name, ok] of Object.entries(checks)) console.log(`  ${ok ? "ok" : "FAIL"} ${name}`);
console.log(`  report: ${reportPath}`);
if (!passed) {
	console.error(JSON.stringify(report.scenario, null, 2));
	process.exit(1);
}
