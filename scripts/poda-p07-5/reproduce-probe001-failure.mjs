#!/usr/bin/env node
/**
 * Exact offline reproduction of Probe 001's observed failure using its preserved
 * bound mission spec: read-before-write of the large fixture, request 1 usage
 * observed (1420+42), request 2 serialized body 13422 rejected with
 * 15000 - 1462 - 13486 - 128 = -76 before PART_A can be written.
 *
 * No real provider call, no repository mutation, no authorization registry use.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	buildIdentityAsExpected,
	collectPodaBuildIdentity,
} from "../../dist/src/poda/p07-5-build-identity.js";
import { buildPodaLiveActivationTemplate } from "../../dist/src/poda/p07-5-live-readiness.js";
import { buildPodaLiveAuthorization } from "../../dist/src/poda/p07-5-live-authorization.js";

const repoRoot = resolve(join(import.meta.dirname, "..", ".."));
const cliEntry = join(repoRoot, "dist", "src", "cli.js");
const outRoot = resolve(
	process.argv.includes("--output")
		? process.argv[process.argv.indexOf("--output") + 1]
		: join(homedir(), "poda-runs", "p07-5", "economic-continuity-probe", "probe001-failure-reproduction"),
);
const sourceMissionPath = resolve(
	process.env.PODA_PROBE001_MISSION_PATH ??
		join(
			homedir(),
			"poda-runs",
			"p07-5",
			"economic-continuity-probe",
			"preserved-probe-001-20261216",
			"first-real-probe-001",
			"bound",
			"poda-economic-continuity-probe-d0.mission.json",
		),
);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const buildIdentity = collectPodaBuildIdentity({ repoRoot });
if (buildIdentity.treeStatus !== "clean") {
	throw new Error(`Probe 001 failure reproduction requires a clean worktree; got ${buildIdentity.treeStatus}`);
}
if (!existsSync(sourceMissionPath)) {
	throw new Error(`preserved Probe 001 bound mission missing: ${sourceMissionPath}`);
}
mkdirSync(outRoot, { recursive: true });

const sourceSpec = JSON.parse(readFileSync(sourceMissionPath, "utf8"));
const missionId = sourceSpec.missionContract.missionId;
const operatorId = "operator-probe001-repro";
const authorizationReference = "PODA-PROBE-001-FAILURE-REPRO";
const spec = JSON.parse(JSON.stringify(sourceSpec));
spec.authorization.operatorId = operatorId;
spec.authorization.authorizationReference = authorizationReference;
spec.missionContract.independentVerifier.approvedRevisionRef = buildIdentity.revisionSha;
spec.missionContract.independentVerifier.approvedRevisionSha = buildIdentity.revisionSha;
spec.missionContract.independentVerifier.verifierArtifactSha256 = sha256(
	readFileSync(join(repoRoot, "src/poda/verifier/p07-5-protected-evaluator.cjs")),
);
spec.upstream = {
	mode: "fake_script",
	script: [
		{
			type: "tool_calls",
			toolCalls: [
				{
					id: "call_00_fznkf739okajye26wpcdde9g",
					name: "read",
					arguments: { path: "/workspace/context-reference.md" },
				},
			],
			usage: { input: 1420, cached: 0, output: 42 },
		},
		{
			type: "message",
			text: "Probe 001 reproduction should be rejected before this response.",
			usage: { input: 10, cached: 0, output: 5 },
		},
	],
	cacheSimulated: true,
};

const now = Date.now();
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
				week: { remainingPercent: 70, resetsAt: new Date(now + 4 * 86_400_000).toISOString(), resetsInSeconds: 4 * 86_400, windowSeconds: 604800 },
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
const scenarioDir = join(outRoot, "scenario");
const missionRoot = join(mkdtempSync(join(tmpdir(), "poda-probe001-repro-")), "missions");
mkdirSync(scenarioDir, { recursive: true });
const missionFile = join(scenarioDir, "scenario.mission.json");
const missionBytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
writeFileSync(missionFile, missionBytes);
const rawSpecSha256 = sha256(missionBytes);
const expectedBuild = buildIdentityAsExpected(buildIdentity);
const runId = `run-probe001-repro-${randomBytes(4).toString("hex")}`;
const credential = `FAKE_COMMANDCODE_CREDENTIAL_${randomBytes(8).toString("hex")}`;
const activation = buildPodaLiveActivationTemplate({
	missionContract: spec.missionContract,
	policy: null,
	runId,
	operatorId,
	authorizationReference,
	approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
	approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
	verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
	accountLabel: "cc-probe001-repro",
	credentialFingerprintSha256: sha256(credential),
	build: expectedBuild,
	quotaSnapshot,
	activationArtifactSha256: "a".repeat(64),
});
const authorization = buildPodaLiveAuthorization({
	spec,
	activation,
	rawSpecSha256,
	authorizationId: `auth-probe001-repro-${runId}`,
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
const canonicalRegistryPath = join(homedir(), ".idu", "poda", "live-authorization-registry.json");
const canonicalRegistryShaBefore = existsSync(canonicalRegistryPath) ? sha256(readFileSync(canonicalRegistryPath)) : null;
const repoStatusBefore = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" });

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
try {
	result = JSON.parse(cliRun.stdout);
} catch {
	result = null;
}
const originalResultPath = resolve(sourceMissionPath, "..", "..", "post-run-evidence", "mission-result.json");
const originalResult = existsSync(originalResultPath) ? JSON.parse(readFileSync(originalResultPath, "utf8")) : null;
const originalTurn = originalResult?.turns?.[0] ?? null;
const originalReq1 = originalTurn?.requestTelemetry?.[0] ?? null;
const originalReq2 = originalTurn?.requestTelemetry?.[1] ?? null;
const originalObserved = {
	request1BodyBytes: originalReq1?.admission?.bodyBytes ?? null,
	request1GrossNewTokens: originalReq1?.usage?.gross ?? null,
	request2BodyBytes: originalReq2?.admission?.bodyBytes ?? null,
	request2InputCeilingTokens: originalReq2?.admission?.inputAdmission?.ceiling ?? null,
	request2AdmissibleOutputNew: originalReq2?.admission?.admissibleOutputNew ?? null,
	formulaResult:
		typeof originalReq1?.usage?.gross === "number" && typeof originalReq2?.admission?.inputAdmission?.ceiling === "number"
			? 15000 - originalReq1.usage.gross - originalReq2.admission.inputAdmission.ceiling - 128
			: null,
};
const turns = result?.turns ?? [];
const turn1Reqs = turns[0]?.requestTelemetry ?? [];
const first = turn1Reqs[0] ?? null;
const second = turn1Reqs[1] ?? null;
const settledNewAfterFirst = first?.usage?.newTokens ?? null;
const secondInputCeiling = second?.admission?.inputAdmission?.ceiling ?? null;
const secondBodyBytes = second?.admission?.bodyBytes ?? null;
const expectedFormula = {
	maxNewTokens: 15000,
	settledNewTokens: settledNewAfterFirst,
	inputCeilingTokens: secondInputCeiling,
	safetyMarginTokens: 128,
	result:
		typeof settledNewAfterFirst === "number" && typeof secondInputCeiling === "number"
			? 15000 - settledNewAfterFirst - secondInputCeiling - 128
			: null,
};
const checks = {
	run_exit_nonzero: cliRun.status !== 0,
	mission_failed: result?.status === "failed",
	turn1_only_and_no_part_a: turns.length === 1 && (result?.turns?.[0]?.changedFiles ?? []).length === 0,
	prewrite_read_tool_observed:
		(result?.turns?.[0]?.requestTelemetry?.[0]?.toolCalls?.emitted ?? 0) >= 1 &&
		(result?.turns?.[0]?.requestTelemetry?.[0]?.termination ?? null) === "completed_with_tool_action",
	original_probe001_evidence_exact:
		originalObserved.request1BodyBytes === 5441 &&
		originalObserved.request1GrossNewTokens === 1462 &&
		originalObserved.request2BodyBytes === 13422 &&
		originalObserved.request2InputCeilingTokens === 13486 &&
		originalObserved.request2AdmissibleOutputNew === -76 &&
		originalObserved.formulaResult === -76,
	request1_observed_usage: first?.usage?.gross === 1462 && first?.usage?.newTokens === 1462,
	request1_body_offline_5440_with_label_delta_1:
		first?.admission?.bodyBytes === 5440 &&
		first?.admission?.inputAdmission?.ceiling === 5504 &&
		first?.admission?.decision === "admitted" &&
		originalObserved.request1BodyBytes - first.admission.bodyBytes === 1,
	request2_body_13421_input_ceiling_13485_offline_label_delta_1:
		secondBodyBytes === 13421 &&
		secondInputCeiling === 13485 &&
		originalObserved.request2BodyBytes - secondBodyBytes === 1 &&
		originalObserved.request2InputCeilingTokens - secondInputCeiling === 1,
	request2_rejected_budget_exceeded:
		second?.admission?.decision === "rejected" &&
		second?.admission?.reason === "budget_exceeded" &&
		second?.termination === "budget_admission_rejected",
	offline_reproduction_formula_minus_75_original_minus_76:
		expectedFormula.settledNewTokens === 1462 &&
		expectedFormula.inputCeilingTokens === 13485 &&
		expectedFormula.result === -75 &&
		second?.admission?.admissibleOutputNew === -75 &&
		originalObserved.formulaResult === -76,
	controller_never_reached_boundary:
		(result?.contextAdministration?.decisions?.length ?? 0) === 1 &&
		result?.contextAdministration?.decisions?.[0]?.action === "continue_session" &&
		(result?.contextAdministration?.checkpoints ?? []).length === 0,
	no_real_provider_call:
		result?.broker?.realProviderCalls === 0 && result?.isolation?.externalInferenceCalls === 0,
	cleanup_effective:
		result?.cleanup?.effective === true &&
		result?.isolation?.leftoversFound === false &&
		(result?.containers ?? []).every((container) => container.containerRemoved === true),
	no_credential_leak:
		!`${cliRun.stdout}\n${cliRun.stderr}`.includes(credential) &&
		!readFileSync(missionFile, "utf8").includes(credential),
};
const canonicalRegistryShaAfter = existsSync(canonicalRegistryPath) ? sha256(readFileSync(canonicalRegistryPath)) : null;
const repoStatusAfter = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" });
checks.canonical_authority_registry_untouched = canonicalRegistryShaBefore === canonicalRegistryShaAfter;
checks.no_repo_mutation = repoStatusBefore === repoStatusAfter;
checks.all_checks_passed = Object.values(checks).every(Boolean);

const report = {
	schemaVersion: 1,
	generatedAt: new Date().toISOString(),
	reproduction: "probe001-exact-failure",
	status: checks.all_checks_passed ? "PASS" : "FAIL",
	checks,
	evidence: {
		missionId,
		sourceMissionPath,
		resultStatus: result?.status ?? null,
		resultReasons: result?.reasons ?? [],
		originalObserved,
		offlineSimulatedProviderLabelDelta:
			"offline fake_script system prompt uses 'PODA fictitious model' (1 byte shorter than real_provider 'PODA CommandCode model'); original observed evidence remains 5441/13422/-76",
		request1: first
			? {
					bodyBytes: first.admission?.bodyBytes ?? null,
					inputCeilingTokens: first.admission?.inputAdmission?.ceiling ?? null,
					decision: first.admission?.decision ?? null,
					usage: first.usage ?? null,
					termination: first.termination ?? null,
				}
			: null,
		request2: second
			? {
					bodyBytes: second.admission?.bodyBytes ?? null,
					inputCeilingTokens: second.admission?.inputAdmission?.ceiling ?? null,
					decision: second.admission?.decision ?? null,
					reason: second.admission?.reason ?? null,
					admissibleOutputNew: second.admission?.admissibleOutputNew ?? null,
					termination: second.termination ?? null,
				}
			: null,
		formula: expectedFormula,
		decisions: result?.contextAdministration?.decisions ?? [],
		isolation: result?.isolation ?? null,
		cleanup: result?.cleanup ?? null,
		accounting: result?.broker?.requests ?? [],
	},
	outputDir: outRoot,
	missionRoot,
};
const reportPath = join(outRoot, "probe001-failure-reproduction-report.json");
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log("PODA Probe 001 failure reproduction:", checks.all_checks_passed ? "PASS" : "FAIL");
for (const [name, ok] of Object.entries(checks)) console.log(`  ${ok ? "ok" : "FAIL"} ${name}`);
console.log(`  report: ${reportPath}`);
if (!checks.all_checks_passed) process.exit(1);
