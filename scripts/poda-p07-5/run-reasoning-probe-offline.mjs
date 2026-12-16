#!/usr/bin/env node
/**
 * PODA v0.1 - integral offline rehearsal for the independent D0 reasoning/write probe.
 *
 * Runs prepare-reasoning-probe through the real CLI, then executes fictitious
 * scripted missions through the real runtime, real Pi in Docker, broker,
 * two-phase verification/El Pellizco, modular reasoning profile, per-request
 * telemetry, budget rejection and cleanup. No real provider, no real
 * authorization and no auto-apply/merge.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildIdentityAsExpected,
	collectPodaBuildIdentity,
} from "../../dist/src/poda/p07-5-build-identity.js";
import { buildPodaLiveActivationTemplate } from "../../dist/src/poda/p07-5-live-readiness.js";
import { buildPodaLiveAuthorization } from "../../dist/src/poda/p07-5-live-authorization.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const cliEntry = join(repoRoot, "dist", "src", "cli.js");
const outRoot = resolve(
	process.argv.includes("--output")
		? process.argv[process.argv.indexOf("--output") + 1]
		: join(homedir(), "poda-runs", "p07-5", "reasoning-probe-offline"),
);
mkdirSync(outRoot, { recursive: true });

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
	return `{${Object.keys(value)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
		.join(",")}}`;
}

const buildIdentity = collectPodaBuildIdentity({ repoRoot });
if (buildIdentity.treeStatus !== "clean") {
	throw new Error(`offline probe rehearsal requires a clean worktree; got ${buildIdentity.treeStatus}`);
}
const expectedBuild = buildIdentityAsExpected(buildIdentity);
const approvedRevision = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
	encoding: "utf8",
}).trim();
const piPackageDir = "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";
const operatorId = "operator-reasoning-probe-offline";
const authorizationReference = "P07.5-REASONING-PROBE-OFFLINE";

const canonicalRegistryPath = join(homedir(), ".idu", "poda", "live-authorization-registry.json");
const canonicalRegistryShaBefore = existsSync(canonicalRegistryPath)
	? sha256(readFileSync(canonicalRegistryPath))
	: null;
const repoStatusBefore = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], {
	encoding: "utf8",
});

// 1) Prepare via the real CLI with operator/authorization linkage.
const preparedDir = join(outRoot, "prepared");
const prepare = spawnSync(
	process.execPath,
	[
		cliEntry,
		"poda",
		"mission",
		"prepare-reasoning-probe",
		"--approved-revision",
		approvedRevision,
		"--source",
		repoRoot,
		"--pi-package",
		piPackageDir,
		"--operator",
		operatorId,
		"--authorize",
		authorizationReference,
		"--output",
		preparedDir,
		"--json",
	],
	{ cwd: repoRoot, encoding: "utf8", timeout: 120_000, maxBuffer: 32 * 1024 * 1024 },
);
let preparePlan = null;
try {
	preparePlan = JSON.parse(prepare.stdout);
} catch {
	preparePlan = null;
}
const planPath = join(preparedDir, "poda-reasoning-write-probe-d0.plan.json");
const missionPath = join(preparedDir, "poda-reasoning-write-probe-d0.mission.json");
const activationPath = join(preparedDir, "poda-reasoning-write-probe-d0.activation-template.json");
const preparedSpec = JSON.parse(readFileSync(missionPath, "utf8"));

const validProbeSource = [
	"export function celsiusToFahrenheit(c) {",
	"  return Math.round((c * 9 / 5 + 32) * 10) / 10;",
	"}",
	"export function fahrenheitToCelsius(f) {",
	"  return Math.round(((f - 32) * 5 / 9) * 10) / 10;",
	"}",
	"",
].join("\n");

const now = Date.now();
const resetsAt = new Date(now + 4 * 86_400_000).toISOString();
function quotaFixture(remaining5h, remainingWeek) {
	return {
		source: "cmdc",
		harness: "commandcode",
		billingModel: "plan",
		plan: null,
		meters: {
			plan: {
				id: "plan",
				label: "credits",
				windows: {
					"5h": { remainingPercent: remaining5h, resetsAt: null, resetsInSeconds: null, windowSeconds: 18000 },
					week: { remainingPercent: remainingWeek, resetsAt, resetsInSeconds: 4 * 86_400, windowSeconds: 604800 },
				},
			},
		},
		capturedAt: new Date(now).toISOString(),
		stale: false,
		unknownReason: null,
	};
}
function gateFixture(capturedAt) {
	return {
		safe: true,
		reason: null,
		remaining5hPct: 80,
		remainingWeeklyPct: 70,
		billing: {
			capturedAt,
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
	};
}
const quotaSnapshots = Array.from({ length: 40 }, () => quotaFixture(80, 70));
const fixtureFile = join(outRoot, "offline-fixture.json");
writeFileSync(
	fixtureFile,
	`${JSON.stringify(
		{
			quotaSnapshots,
			billingGates: quotaSnapshots.map((snapshot) => gateFixture(snapshot.capturedAt)),
		},
		null,
		2,
	)}\n`,
	"utf8",
);

function buildScenarioSpec(name, options) {
	const missionId = `poda-reasoning-probe-offline-${name}`;
	const spec = JSON.parse(JSON.stringify(preparedSpec));
	spec.missionContract.missionId = missionId;
	spec.missionContract.budget = {
		...spec.missionContract.budget,
		...options.budgetOverride,
	};
	spec.missionContract.deadline = {
		maxWallClockMs: spec.missionContract.budget.maxWallClockMs,
		deadlineAt: null,
	};
	spec.turns = options.turns;
	spec.upstream = { mode: "fake_script", script: options.script, cacheSimulated: true };
	spec.verification.criteria.missionId = missionId;
	spec.workspace = { kind: "existing", sourceDir: preparedSpec.workspace.sourceDir };
	spec.cancelAfterMs = null;
	spec.cancelWhen = null;
	spec.executor.maxWallClockMs = 120_000;
	return spec;
}

function runScenario(name, spec, expectStatus, extraAssertions) {
	const runId = `run-probe-offline-${name}-${randomBytes(4).toString("hex")}`;
	const credential = `FAKE_COMMANDCODE_CREDENTIAL_${randomBytes(8).toString("hex")}`;
	const scenarioDir = join(outRoot, name);
	mkdirSync(scenarioDir, { recursive: true });
	const missionFile = join(scenarioDir, `${name}.mission.json`);
	const missionBytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
	writeFileSync(missionFile, missionBytes);
	const rawSpecSha256 = sha256(missionBytes);
	const activation = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: null,
		runId,
		operatorId,
		authorizationReference,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel: "cc-offline-fake-probe",
		credentialFingerprintSha256: sha256(credential),
		build: expectedBuild,
		quotaSnapshot: quotaSnapshots[0],
		activationArtifactSha256: "b".repeat(64),
	});
	const authorization = buildPodaLiveAuthorization({
		spec,
		activation,
		rawSpecSha256,
		authorizationId: `auth-probe-${runId}`,
		runId,
		operatorId,
		authorizationReference,
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + 10 * 60_000).toISOString(),
		build: expectedBuild,
	});
	const authorizationFile = join(scenarioDir, `${name}.authorization.json`);
	writeFileSync(
		authorizationFile,
		`${JSON.stringify({ schemaVersion: 1, authorization, activation }, null, 2)}\n`,
		"utf8",
	);
	const registryFile = join(scenarioDir, `${name}.registry.json`);
	const missionRoot = join(scenarioDir, "missions");
	const cliRun = spawnSync(
		process.execPath,
		[
			cliEntry,
			"poda",
			"mission",
			"run",
			"--mission",
			missionFile,
			"--authorize",
			authorizationReference,
			"--operator",
			operatorId,
			"--authorization-file",
			authorizationFile,
			"--credential-stdin",
			"--offline-rehearsal",
			"--offline-fixture",
			fixtureFile,
			"--authorization-registry",
			registryFile,
			"--mission-root",
			missionRoot,
			"--json",
		],
		{
			cwd: repoRoot,
			encoding: "utf8",
			input: `${credential}\n`,
			timeout: 300_000,
			maxBuffer: 32 * 1024 * 1024,
		},
	);
	let result = null;
	try {
		result = JSON.parse(cliRun.stdout);
	} catch {
		result = null;
	}
	const checks = {
		cli_exit_expected: cliRun.status === (expectStatus === "completed" ? 0 : 1),
		status_expected: result?.status === expectStatus,
		no_real_provider_call:
			result?.broker?.realProviderCalls === 0 && result?.isolation?.externalInferenceCalls === 0,
		no_credential_leak: !`${cliRun.stdout}\n${cliRun.stderr}`.includes(credential),
		...(extraAssertions ? extraAssertions(result) : {}),
	};
	return {
		name,
		runId,
		credential,
		missionFile,
		authorizationFile,
		cliExit: cliRun.status,
		stderr: cliRun.stderr,
		result,
		checks,
	};
}

const scenarios = {};

// Scenario A: successful small programming write with explicit reasoning_effort="off".
{
	const spec = buildScenarioSpec("small-write-success", {
		turns: [{ prompt: preparedSpec.turns[0].prompt }],
		script: [
			{
				type: "tool_calls",
				toolCalls: [
					{
						id: "call_write_temperature",
						name: "write",
						arguments: { path: "temperature.mjs", content: validProbeSource },
					},
				],
				usage: { input: 520, cached: 0, output: 42 },
			},
			{
				type: "message",
				text: "Created temperature.mjs with independent conversion functions.",
				usage: { input: 90, cached: 0, output: 12 },
			},
		],
	});
	scenarios.smallWriteSuccess = runScenario("small-write-success", spec, "completed", (result) => {
		const telemetry = result?.turns?.[0]?.requestTelemetry ?? [];
		const completed = (result?.broker?.requests ?? []).filter((record) => record.status === "completed");
		return {
			verification_passed: result?.verification?.passed === true,
			criteria_satisfied_early:
				result?.supervisedCycle?.stopReason === "criteria_satisfied" &&
				result?.supervisedCycle?.earlyFinished === true &&
				result?.supervisedCycle?.attempts?.length === 1,
			behavioral_acceptance_independent:
				result?.verification?.criteria?.commands?.some?.((command) => command.id === "reasoning-write-probe-behavior") === true ||
				JSON.stringify(result?.verification ?? {}).includes("reasoning-write-probe-behavior"),
			reasoning_wire_explicit_none:
				completed.length >= 2 &&
				completed.every(
					(record) =>
						record.reasoning?.requestedEffort === "off" &&
						record.reasoning?.parameterSent?.present === true &&
						record.reasoning?.parameterSent?.field === "reasoning_effort" &&
						record.reasoning?.parameterSent?.value === "off",
				),
			effective_effort_unknown:
				completed.length >= 2 &&
				completed.every((record) => record.reasoning?.effectiveEffort?.status === "unknown"),
			per_request_telemetry:
				telemetry.length === completed.length &&
				telemetry.every(
					(record) =>
						record.reasoning?.requestedEffort === "off" &&
						record.reasoning?.parameterSent?.present === true &&
						record.reasoning?.parameterSent?.field === "reasoning_effort" &&
						record.reasoning?.parameterSent?.value === "off" &&
						record.outputLimit?.requested === 8192 &&
						typeof record.outputLimit?.effective === "number" &&
						record.outputLimit.effective <= 8192,
				),
			termination_distinct:
				telemetry.some((record) => record.termination === "completed_with_tool_action") &&
				telemetry.some((record) => record.termination === "completed_with_public_text"),
			profile_evidence:
				result?.containers?.[0]?.reasoningProfile?.requested?.effort === "off" &&
				result?.containers?.[0]?.reasoningProfile?.effective?.piModelsConfig?.modelReasoningFlag === true &&
				result?.containers?.[0]?.reasoningProfile?.effective?.piModelsConfig?.compat?.supportsReasoningEffort === true,
			cleanup_effective:
				(result?.containers ?? []).every((container) => container.containerRemoved === true) &&
				result?.isolation?.leftoversFound === false &&
				result?.cleanup?.effective === true,
		};
	});
}

// Scenario B: tight budget causes precautionary broker admission rejection and distinct telemetry classification.
{
	const spec = buildScenarioSpec("budget-admission-rejection", {
		turns: [{ prompt: preparedSpec.turns[0].prompt }],
		budgetOverride: { maxGrossTokens: 100, maxNewTokens: 100 },
		script: [
			{
				type: "message",
				text: "This request must be rejected before any provider call.",
				usage: { input: 10, cached: 0, output: 5 },
			},
		],
	});
	scenarios.budgetAdmissionRejection = runScenario(
		"budget-admission-rejection",
		spec,
		"failed",
		(result) => {
			const telemetry = result?.turns?.[0]?.requestTelemetry ?? [];
			const rejected = (result?.broker?.requests ?? []).filter(
				(record) => record.status === "rejected" && record.reason === "budget_exceeded",
			);
			return {
				broker_budget_rejected: rejected.length >= 1,
				rejection_has_requested_output:
					rejected.length >= 1 &&
					rejected.every(
						(record) =>
							record.maxTokens?.requested === 8192 &&
							record.maxTokens?.effective === null &&
							record.maxTokens?.admitted === false,
					),
				telemetry_budget_classified:
					telemetry.some(
						(record) =>
							record.termination === "budget_admission_rejected" &&
							record.budgetAdmissionRejected === true &&
							record.budgetRejectionReason === "budget_exceeded",
					),
				precautionary_admission_preserved:
					rejected.length >= 1 &&
					rejected.every(
						(record) =>
							record.inputAdmission?.verifiedUpperBound === false &&
							String(record.inputAdmission?.policy ?? "").includes("no_verified_provider_tokenizer_bound"),
					),
				no_provider_call: result?.broker?.realProviderCalls === 0,
				cleanup_effective:
					(result?.containers ?? []).every((container) => container.containerRemoved === true) &&
					result?.isolation?.leftoversFound === false &&
					result?.cleanup?.effective === true,
			};
		},
	);
}

// Secret scan across generated files.
const secretLeaks = [];
function scan(dir) {
	if (!existsSync(dir)) return;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) scan(abs);
		else if (entry.isFile()) {
			try {
				const text = readFileSync(abs, "utf8");
				for (const scenario of Object.values(scenarios)) {
					if (text.includes(scenario.credential)) secretLeaks.push(abs);
				}
			} catch {
				// ignore binary
			}
		}
	}
}
scan(outRoot);

const canonicalRegistryShaAfter = existsSync(canonicalRegistryPath)
	? sha256(readFileSync(canonicalRegistryPath))
	: null;
const repoStatusAfter = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], {
	encoding: "utf8",
});

const prepareChecks = {
	prepare_exit_0: prepare.status === 0,
	prepare_plan_linked:
		preparePlan?.status === "prepared_inactive_ready_for_activation" &&
		preparePlan?.operatorLinked === true &&
		preparePlan?.operatorId === operatorId &&
		preparePlan?.authorizationReference === authorizationReference,
	prepare_budget_exact:
		preparedSpec.missionContract.budget.maxTurns === 1 &&
		preparedSpec.missionContract.budget.maxGenerativeProcesses === 1 &&
		preparedSpec.missionContract.budget.maxGrossTokens === 20_000 &&
		preparedSpec.missionContract.budget.maxNewTokens === 12_000 &&
		preparedSpec.missionContract.budget.maxWallClockMs === 120_000 &&
		preparedSpec.missionContract.budget.maxNativeActivityEvents === 20 &&
		preparedSpec.missionContract.budget.maxAdditionalUsd === 0 &&
		preparePlan?.budget?.maxTurns === 1,
	prepare_output_limit_8192:
		preparedSpec.executor?.maxOutputTokensPerRequest === 8192 &&
		preparePlan?.outputLimit?.maxOutputTokensPerRequest === 8192 &&
		preparePlan?.outputLimit?.scope === "per_request_policy_ceiling_not_a_verified_model_capability",
	prepare_reasoning_profile_off_probe002_evidence:
		preparedSpec.executor?.reasoning?.requested?.effort === "off" &&
		preparedSpec.executor?.reasoning?.requested?.wireParameter?.field === "reasoning_effort" &&
		preparedSpec.executor?.reasoning?.requested?.wireParameter?.value === "off" &&
		preparedSpec.executor?.reasoning?.requested?.wireParameter?.status === "verified_supported" &&
		preparedSpec.executor?.reasoning?.capabilities?.verified?.endpointReasoningEffortAcceptance === "supported" &&
		preparedSpec.executor?.reasoning?.capabilities?.verified?.effectiveEffortObservability === "unknown" &&
		preparedSpec.executor?.reasoning?.capabilities?.verified?.endpointObservationEvidence?.effectiveInternalEffort === "unknown" &&
		preparedSpec.executor?.reasoning?.capabilities?.verified?.endpointObservationEvidence?.generalModelReasoningCapabilityDemonstrated === false &&
		preparedSpec.executor?.reasoning?.capabilities?.verified?.endpointObservationEvidence?.otherEffortValuesTested === false &&
		preparedSpec.executor?.reasoning?.capabilities?.verified?.endpointObservationEvidence?.preservedEvidenceManifestSha256 ===
			"08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c" &&
		preparePlan?.reasoningProfile?.requestedEffort === "off",
	prepare_independent_programming_task:
		JSON.stringify(preparedSpec.missionContract.authorizedPaths) === JSON.stringify(["temperature.mjs"]) &&
		preparedSpec.verification?.criteria?.requiredFiles?.some(
			(file) => file.path === "temperature.mjs" && String(file.containsText ?? "").includes("celsiusToFahrenheit"),
		) &&
		preparedSpec.verification?.criteria?.commands?.some(
			(command) => command.id === "reasoning-write-probe-behavior",
		) &&
		preparePlan?.task?.notNonceOnly === true,
	prepare_definitive_hashes:
		preparePlan?.missionSpecSha256 === sha256(readFileSync(missionPath)) &&
		preparePlan?.activationTemplateSha256 === sha256(readFileSync(activationPath)),
	prepare_policy_distinct:
		preparePlan?.policy?.policyVersion === "poda-reasoning-write-probe/v1" &&
		preparePlan?.policy?.reasoningEffortControlRequired === true &&
		preparePlan?.policy?.effectiveEffortObservability === "unknown_until_provider_evidence",
	prepare_activation_template_linked:
		existsSync(activationPath) &&
		JSON.parse(readFileSync(activationPath, "utf8")).operatorId === operatorId &&
		JSON.parse(readFileSync(activationPath, "utf8")).authorizationReference === authorizationReference,
	prepare_submit_command_complete:
		typeof preparePlan?.submitCommand === "string" &&
		preparePlan.submitCommand.includes("--authorization-file") &&
		preparePlan.submitCommand.includes("--credential-stdin") &&
		preparePlan.submitCommand.includes("--follow"),
};

const checks = {
	...prepareChecks,
	scenario_small_write_success: Object.values(scenarios.smallWriteSuccess.checks).every(Boolean),
	scenario_budget_admission_rejection:
		Object.values(scenarios.budgetAdmissionRejection.checks).every(Boolean),
	no_secret_leaks: secretLeaks.length === 0,
	canonical_authority_registry_untouched: canonicalRegistryShaBefore === canonicalRegistryShaAfter,
	no_repo_mutation_or_auto_apply: repoStatusBefore === repoStatusAfter,
	no_probe_implementation_added_to_repo: !existsSync(join(repoRoot, "temperature.mjs")),
};

const report = {
	schemaVersion: 1,
	generatedAt: new Date().toISOString(),
	entryPoint: "node dist/src/cli.js poda mission prepare-reasoning-probe && poda mission run --offline-rehearsal",
	offlineRehearsal: true,
	realProviderCalls: 0,
	buildIdentity,
	approvedRevision,
	preparePlan,
	scenarios,
	secretLeaks,
	canonicalAuthorityRegistryUntouched: canonicalRegistryShaBefore === canonicalRegistryShaAfter,
	checks,
	passed: Object.values(checks).every(Boolean),
};
writeFileSync(join(outRoot, "reasoning-probe-offline-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(`PODA reasoning-probe offline rehearsal: ${report.passed ? "PASS" : "FAIL"}`);
for (const [name, ok] of Object.entries(checks)) console.log(`  ${ok ? "ok" : "FAIL"} ${name}`);
for (const scenario of Object.values(scenarios)) {
	for (const [name, ok] of Object.entries(scenario.checks)) {
		if (!ok) console.log(`  FAIL ${scenario.name}.${name}`);
	}
}
console.log(`  report: ${join(outRoot, "reasoning-probe-offline-report.json")}`);
process.exit(report.passed ? 0 : 1);
