import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildPodaReasoningWriteProbeMissionSpec,
	PODA_REASONING_PROBE_BUDGET,
	PODA_REASONING_PROBE_MISSION_ID,
	PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT,
} from "../src/poda/p07-5-first-mission.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

const pilotPiPackageDir = (() => {
	try {
		return resolvePilotsPiPackageDir();
	} catch {
		return "<PI_PACKAGE_DIR>";
	}
})();

function sha256(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}

const VALID_TEMPERATURE_MODULE = [
	"export function celsiusToFahrenheit(c) {",
	"  return Math.round((c * 9 / 5 + 32) * 10) / 10;",
	"}",
	"export function fahrenheitToCelsius(f) {",
	"  return Math.round(((f - 32) * 5 / 9) * 10) / 10;",
	"}",
	"",
].join("\n");

test("Phase G independent D0 probe mission has programming acceptance, reduced explicit budget and bounded Probe 002 CommandCode off evidence", () => {
	const workspace = mkdtempSync(join(tmpdir(), "poda-probe-workspace-"));
	writeFileSync(join(workspace, "README.md"), "D0 probe workspace\n", "utf8");
	const spec = buildPodaReasoningWriteProbeMissionSpec({
		verifierRepoRoot: process.cwd(),
		approvedRevisionRef: "a".repeat(40),
		approvedRevisionSha: "a".repeat(40),
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir: pilotPiPackageDir,
		workspaceSourceDir: workspace,
		operatorId: "operator-probe",
		authorizationReference: "P07.5-REASONING-PROBE",
		activation: null,
	});
	assert.equal(spec.missionContract.missionId, PODA_REASONING_PROBE_MISSION_ID);
	assert.deepEqual(spec.missionContract.authorizedPaths, ["temperature.mjs"]);
	assert.equal(spec.missionContract.dataClass, "D0");
	assert.deepEqual(spec.missionContract.budget, PODA_REASONING_PROBE_BUDGET);
	assert.equal(spec.missionContract.budget.maxTurns, 1);
	assert.equal(spec.missionContract.budget.maxGenerativeProcesses, 1);
	assert.equal(spec.missionContract.budget.maxGrossTokens, 20_000);
	assert.equal(spec.missionContract.budget.maxNewTokens, 12_000);
	assert.equal(spec.missionContract.budget.maxAdditionalUsd, 0);
	assert.equal(spec.executor.maxOutputTokensPerRequest, 8192);
	assert.equal(spec.executor.reasoning?.requested.effort, "off");
	assert.equal(spec.executor.reasoning?.requested.wireParameter?.field, "reasoning_effort");
	assert.equal(spec.executor.reasoning?.requested.wireParameter?.value, "off");
	assert.equal(spec.executor.reasoning?.requested.wireParameter?.status, "verified_supported");
	assert.equal(spec.executor.reasoning?.capabilities.verified.endpointReasoningEffortAcceptance, "supported");
	assert.equal(spec.executor.reasoning?.capabilities.verified.effectiveEffortObservability, "unknown");
	assert.equal(spec.executor.reasoning?.capabilities.verified.endpointObservationEvidence?.effectiveInternalEffort, "unknown");
	assert.equal(spec.executor.reasoning?.capabilities.verified.endpointObservationEvidence?.generalModelReasoningCapabilityDemonstrated, false);
	assert.equal(spec.executor.reasoning?.capabilities.verified.endpointObservationEvidence?.otherEffortValuesTested, false);
	assert.equal(
		spec.executor.reasoning?.capabilities.verified.endpointObservationEvidence?.preservedEvidenceManifestSha256,
		"08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c",
	);
	assert.equal(spec.executor.reasoning?.capabilities.unknown.includes("commandcode_endpoint_reasoning_effort_acceptance"), false);
	assert.ok(spec.executor.reasoning?.capabilities.unknown.includes("commandcode_effective_effort_observability"));
	assert.ok(spec.executor.reasoning?.capabilities.unknown.includes("commandcode_other_effort_value_acceptance"));
	assert.equal(spec.turns.length, 1);
	assert.match(spec.turns[0]!.prompt, /temperature\.mjs/);
	assert.match(spec.turns[0]!.prompt, /celsiusToFahrenheit/);
	assert.match(spec.turns[0]!.prompt, /fahrenheitToCelsius/);
	assert.match(spec.turns[0]!.prompt, /rounded to one decimal/);
	assert.equal(/nonce/i.test(spec.turns[0]!.prompt), false);
	const required = spec.verification.criteria.requiredFiles ?? [];
	assert.equal(required.some((file) => file.path === "temperature.mjs" && file.containsText === "export function celsiusToFahrenheit"), true);
	const behavior = spec.verification.criteria.commands?.find((command) => command.id === "reasoning-write-probe-behavior");
	assert.ok(behavior);
	assert.equal(behavior?.command, "node");
	assert.equal(behavior?.args[0], "-e");
	assert.equal(behavior?.args[1], PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT);
	assert.match(PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT, /celsiusToFahrenheit/);
	assert.match(PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT, /fahrenheitToCelsius/);
	assert.match(PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT, /98\.6/);
	assert.match(PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT, /37\.8/);
	assert.equal(/nonce/i.test(PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT), false);
	assert.equal(spec.missionContract.acceptanceCriteria.some((criterion) => /not a nonce echo/i.test(criterion)), true);

	// Behavioral acceptance passes the real small programming file and rejects a nonce-only file.
	const goodDir = mkdtempSync(join(tmpdir(), "poda-probe-good-"));
	writeFileSync(join(goodDir, "temperature.mjs"), VALID_TEMPERATURE_MODULE, "utf8");
	const good = spawnSync(process.execPath, ["-e", PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT], {
		cwd: goodDir,
		encoding: "utf8",
		timeout: 10_000,
	});
	assert.equal(good.status, 0, `${good.stdout}\n${good.stderr}`);
	assert.match(good.stdout, /PODA_REASONING_WRITE_PROBE_OK/);
	const badDir = mkdtempSync(join(tmpdir(), "poda-probe-bad-"));
	writeFileSync(
		join(badDir, "temperature.mjs"),
		"export function celsiusToFahrenheit(){return 0;}\nexport function fahrenheitToCelsius(){return 0;}\n// A nonce-only or hardcoded stub must fail independent behavioral acceptance.\n",
		"utf8",
	);
	const bad = spawnSync(process.execPath, ["-e", PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT], {
		cwd: badDir,
		encoding: "utf8",
		timeout: 10_000,
	});
	assert.notEqual(bad.status, 0);
});

test("Phase G low reasoning effort probe keeps endpoint acceptance unknown without extrapolation from Probe 002 off evidence", () => {
	const workspace = mkdtempSync(join(tmpdir(), "poda-probe-low-workspace-"));
	writeFileSync(join(workspace, "README.md"), "D0 probe workspace\n", "utf8");
	const spec = buildPodaReasoningWriteProbeMissionSpec({
		verifierRepoRoot: process.cwd(),
		approvedRevisionRef: "b".repeat(40),
		approvedRevisionSha: "b".repeat(40),
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir: pilotPiPackageDir,
		workspaceSourceDir: workspace,
		operatorId: "operator-probe-low",
		authorizationReference: "P07.5-REASONING-PROBE-LOW",
		activation: null,
		reasoningEffort: "low",
	});
	assert.equal(spec.executor.reasoning?.requested.effort, "low");
	assert.equal(spec.executor.reasoning?.requested.wireParameter?.value, "low");
	assert.equal(spec.executor.reasoning?.requested.wireParameter?.status, "candidate_experimental_unverified");
	assert.equal(spec.executor.reasoning?.capabilities.verified.endpointReasoningEffortAcceptance, "unknown");
	assert.equal(spec.executor.reasoning?.capabilities.verified.reasoningEffortParameter, "unknown");
	assert.equal(spec.executor.reasoning?.capabilities.verified.endpointObservationEvidence, null);
	assert.ok(spec.executor.reasoning?.capabilities.unknown.includes("commandcode_endpoint_reasoning_effort_acceptance"));
	assert.ok(spec.executor.reasoning?.capabilities.unknown.includes("effective_provider_effort"));
	const notes = spec.executor.reasoning?.notes.join(" ") ?? "";
	assert.match(notes, /off only/i);
	assert.match(notes, /low remain unknown/i);
});

test("Phase G prepare-reasoning-probe writes inactive operator-linked mission, activation template and definitive hashes", () => {
	const output = mkdtempSync(join(tmpdir(), "poda-reasoning-probe-prepare-"));
	const run = spawnSync(
		process.execPath,
		[
			join(process.cwd(), "dist", "src", "cli.js"),
			"poda",
			"mission",
			"prepare-reasoning-probe",
			"--approved-revision",
			"a".repeat(40),
			"--source",
			process.cwd(),
			"--pi-package",
			pilotPiPackageDir,
			"--operator",
			"operator-probe-prepare",
			"--authorize",
			"PODA-REASONING-WRITE-PROBE-TEST",
			"--output",
			output,
			"--json",
		],
		{ encoding: "utf8", timeout: 60_000 },
	);
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	const planPath = join(output, "poda-reasoning-write-probe-d0.plan.json");
	const missionPath = join(output, "poda-reasoning-write-probe-d0.mission.json");
	const activationPath = join(output, "poda-reasoning-write-probe-d0.activation-template.json");
	const plan = JSON.parse(readFileSync(planPath, "utf8")) as {
		status: string;
		operatorLinked: boolean;
		operatorId: string;
		authorizationReference: string;
		policy: { policyVersion: string; reasoningEffortControlRequired: boolean; effectiveEffortObservability: string };
		budget: { maxTurns: number; maxGrossTokens: number; maxNewTokens: number; maxAdditionalUsd: number };
		outputLimit: { maxOutputTokensPerRequest: number; scope: string };
		reasoningProfile: {
			profileId: string;
			requestedEffort: string;
			requested: { wireParameter: { field: string; value: string; status: string } };
			capabilities: {
				verified: {
					endpointReasoningEffortAcceptance: string;
					effectiveEffortObservability: string;
					endpointObservationEvidence?: {
						effectiveInternalEffort?: string;
						generalModelReasoningCapabilityDemonstrated?: boolean;
						otherEffortValuesTested?: boolean;
						preservedEvidenceManifestSha256?: string;
					} | null;
				};
			};
		};
		task: { authorizedPaths: string[]; notNonceOnly: boolean; behavioralAcceptanceCommandId: string };
		missionSpecSha256: string;
		activationTemplateSha256: string;
		activationTemplateFile: string;
		submitCommand: string;
		offlineRehearsalScript: string;
		offlineRehearsalNote: string;
		specFile: string;
		notExecuted: boolean;
	};
	const spec = JSON.parse(readFileSync(missionPath, "utf8")) as {
		authorization: { operatorId: string; authorizationReference: string };
		missionContract: { budget: Record<string, unknown>; authorizedPaths: string[] };
		executor: {
			maxOutputTokensPerRequest: number;
			reasoning: { requested: { effort: string; wireParameter: { field: string; value: string } } };
		};
		upstream: { mode: string; activation: unknown };
	};
	const activation = JSON.parse(readFileSync(activationPath, "utf8")) as {
		operatorId: string;
		authorizationReference: string;
		runId: string;
		approvedRevisionSha: string;
		policySha256: string;
	};
	assert.equal(plan.status, "prepared_inactive_ready_for_activation");
	assert.equal(plan.operatorLinked, true);
	assert.equal(plan.operatorId, "operator-probe-prepare");
	assert.equal(plan.authorizationReference, "PODA-REASONING-WRITE-PROBE-TEST");
	assert.equal(plan.policy.policyVersion, "poda-reasoning-write-probe/v1");
	assert.equal(plan.policy.reasoningEffortControlRequired, true);
	assert.equal(plan.policy.effectiveEffortObservability, "unknown_until_provider_evidence");
	assert.deepEqual(plan.budget, {
		maxTurns: 1,
		maxGenerativeProcesses: 1,
		maxGrossTokens: 20_000,
		maxNewTokens: 12_000,
		maxWallClockMs: 120_000,
		maxNativeActivityEvents: 20,
		maxAdditionalUsd: 0,
		providerCaps: { commandcode: { max5hPp: 1, maxWeeklyPp: 0.5 } },
		reserve5hPct: 20,
		reserveWeeklyPct: 25,
	});
	assert.equal(plan.outputLimit.maxOutputTokensPerRequest, 8192);
	assert.match(plan.outputLimit.scope, /per_request_policy_ceiling_not_a_verified_model_capability/);
	assert.equal(plan.reasoningProfile.requestedEffort, "off");
	assert.equal(plan.reasoningProfile.requested.wireParameter.field, "reasoning_effort");
	assert.equal(plan.reasoningProfile.requested.wireParameter.value, "off");
	assert.equal(plan.reasoningProfile.requested.wireParameter.status, "verified_supported");
	assert.equal(plan.reasoningProfile.capabilities.verified.endpointReasoningEffortAcceptance, "supported");
	assert.equal(plan.reasoningProfile.capabilities.verified.endpointObservationEvidence?.effectiveInternalEffort, "unknown");
	assert.equal(plan.reasoningProfile.capabilities.verified.endpointObservationEvidence?.generalModelReasoningCapabilityDemonstrated, false);
	assert.deepEqual(plan.task.authorizedPaths, ["temperature.mjs"]);
	assert.equal(plan.task.notNonceOnly, true);
	assert.equal(plan.task.behavioralAcceptanceCommandId, "reasoning-write-probe-behavior");
	assert.equal(plan.missionSpecSha256, sha256(readFileSync(missionPath)));
	assert.equal(plan.activationTemplateSha256, sha256(readFileSync(activationPath)));
	assert.equal(plan.activationTemplateFile, activationPath);
	assert.equal(plan.notExecuted, true);
	assert.equal(spec.authorization.operatorId, "operator-probe-prepare");
	assert.equal(spec.authorization.authorizationReference, "PODA-REASONING-WRITE-PROBE-TEST");
	assert.equal(spec.executor.maxOutputTokensPerRequest, 8192);
	assert.equal(spec.executor.reasoning.requested.effort, "off");
	assert.equal(spec.executor.reasoning.requested.wireParameter.value, "off");
	assert.equal(spec.upstream.mode, "real_provider");
	assert.equal(spec.upstream.activation, null);
	assert.equal(activation.operatorId, "operator-probe-prepare");
	assert.equal(activation.authorizationReference, "PODA-REASONING-WRITE-PROBE-TEST");
	assert.equal(activation.runId, "PENDING_RUN_ID");
	assert.equal(activation.approvedRevisionSha, "a".repeat(40));
	assert.match(activation.policySha256, /^[0-9a-f]{64}$/);
	assert.equal(existsSync(join(output, "workspace", "README.md")), true);
	assert.ok(plan.submitCommand.startsWith(`node "${join(process.cwd(), "dist", "src", "cli.js")}" poda mission run`));
	assert.equal(plan.submitCommand.includes("idu-pi"), false);
	assert.ok(plan.submitCommand.includes("--authorization-file"));
	assert.ok(plan.submitCommand.includes("--credential-stdin"));
	assert.ok(plan.submitCommand.includes("--follow"));
	assert.match(plan.offlineRehearsalScript, /run-reasoning-probe-offline\.mjs/);
	assert.match(plan.offlineRehearsalNote, /real_provider.*offline-rehearsal/i);
	assert.equal(plan.specFile, missionPath);
	assert.equal("offlineRehearsalCommand" in plan, false);
});
