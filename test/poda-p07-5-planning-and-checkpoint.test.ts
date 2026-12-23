import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluatePodaPartialCriteria } from "../src/poda/p07-5-mission-runtime.js";
import {
	PODA_ECONOMIC_CONTINUITY_APPROVAL_PHRASE,
	PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_ACCEPTANCE_SCRIPT,
	PODA_ECONOMIC_CONTINUITY_BUDGET,
	PODA_ECONOMIC_CONTINUITY_CONTEXT_REFERENCE,
	PODA_ECONOMIC_CONTINUITY_MISSION_ID,
	PODA_ECONOMIC_CONTINUITY_OK_LINE,
	PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE,
	PODA_ECONOMIC_CONTINUITY_PART_B_LINE,
	PODA_ECONOMIC_CONTINUITY_POLICY,
	PODA_ECONOMIC_CONTINUITY_PRESSURE_CLASSIFICATION,
	PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE,
	PODA_ECONOMIC_CONTINUITY_UNIT1_NEUTRAL_CONTEXT,
} from "../src/poda/p07-5-first-mission.js";
import {
	PODA_R5_CANDIDATE_ORIGINAL_SHA256,
	createPodaUntrustedCandidateCheckpoint,
	materializePodaUntrustedCandidateCheckpoint,
	validatePodaUntrustedCandidateCheckpoint,
} from "../src/poda/p07-5-untrusted-candidate-checkpoint.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

const pilotPiPackageDir = (() => {
	try {
		return resolvePilotsPiPackageDir();
	} catch {
		return "<PI_PACKAGE_DIR>";
	}
})();

test("incremental planning partial criteria are evaluated separately from final acceptance and reject path escape", () => {
	const workspace = mkdtempSync(join(tmpdir(), "poda-partial-criteria-"));
	mkdirSync(join(workspace, "src", "poda", "observer"), { recursive: true });
	writeFileSync(
		join(workspace, "src", "poda", "observer", "observer-model.ts"),
		"export function known<T>(value:T){return {known:true,value};}\nexport function unknown<T>(){return {known:false,value:null};}\n",
		"utf8",
	);
	const results = evaluatePodaPartialCriteria({
		workspacePath: workspace,
		criteria: [
			{
				id: "unit-2-buildObserverView",
				checks: [
					{ path: "src/poda/observer/observer-model.ts", containsText: "export function buildObserverView" },
				],
			},
			{
				id: "unit-1-helpers",
				checks: [
					{ path: "src/poda/observer/observer-model.ts", minBytes: 50, containsText: "known" },
				],
			},
			{
				id: "path-escape",
				checks: [{ path: "../outside.ts" }],
			},
		],
	});
	assert.equal(results.length, 3);
	assert.equal(results[0]?.criterionId, "unit-2-buildObserverView");
	assert.equal(results[0]?.passed, false);
	assert.equal(results[0]?.checks[0]?.containsText, false);
	assert.equal(results[0]?.note, "partial_unit_criterion_not_final_acceptance");
	assert.equal(results[1]?.passed, true);
	assert.equal(results[1]?.note, "partial_unit_criterion_not_final_acceptance");
	assert.equal(results[2]?.passed, false);
	assert.equal(results[2]?.checks[0]?.exists, false);
});

test("economic continuity behavioral acceptance rejects marker-only output and validates exact sequential PART_A to PART_B protocol", () => {
	const workspace = mkdtempSync(join(tmpdir(), "poda-continuity-behavior-"));
	const runAcceptance = (content: string) => {
		writeFileSync(join(workspace, "continuity-output.txt"), content, "utf8");
		return spawnSync(process.execPath, ["-e", PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_ACCEPTANCE_SCRIPT], {
			cwd: workspace,
			encoding: "utf8",
			timeout: 30_000,
		});
	};
	const markerOnly = runAcceptance("PART_A\nPART_B\nCONTINUITY_OK\n");
	assert.notEqual(markerOnly.status, 0);
	const exact = [
		PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE,
		PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE,
		PODA_ECONOMIC_CONTINUITY_PART_B_LINE,
		PODA_ECONOMIC_CONTINUITY_OK_LINE,
	].join("\n");
	const accepted = runAcceptance(`${exact}\n`);
	assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`);
	assert.match(accepted.stdout, /PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_OK/);
	const duplicate = runAcceptance(
		[
			PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE,
			PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE,
			PODA_ECONOMIC_CONTINUITY_PART_B_LINE,
			PODA_ECONOMIC_CONTINUITY_PART_B_LINE,
			PODA_ECONOMIC_CONTINUITY_OK_LINE,
		].join("\n"),
	);
	assert.notEqual(duplicate.status, 0);
	const wrongState = runAcceptance(
		[
			PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE.replace("status=partial", "status=complete"),
			PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE,
			PODA_ECONOMIC_CONTINUITY_PART_B_LINE,
			PODA_ECONOMIC_CONTINUITY_OK_LINE,
		].join("\n"),
	);
	assert.notEqual(wrongState.status, 0);
	const reordered = runAcceptance(
		[
			PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE,
			PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE,
			PODA_ECONOMIC_CONTINUITY_OK_LINE,
			PODA_ECONOMIC_CONTINUITY_PART_B_LINE,
		].join("\n"),
	);
	assert.notEqual(reordered.status, 0);
});

test("untrusted candidate checkpoint preserves provenance/sha, validates sanitization and requires explicit future authorization to materialize", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-candidate-checkpoint-"));
	const source = join(root, "observer-model.ts");
	const sourceContent = [
		"/** Passive pure helper foundation. */",
		'import type { PodaObserverKnown } from "../poda-observer-contract.js";',
		"export function known<T>(value: T): PodaObserverKnown<T> { return { known: true, value }; }",
		"export function unknown<T>(): PodaObserverKnown<T> { return { known: false, value: null }; }",
		"",
	].join("\n");
	writeFileSync(source, sourceContent, "utf8");
	const checkpointDir = join(root, "checkpoint");
	const checkpoint = createPodaUntrustedCandidateCheckpoint({
		sourceFile: source,
		relativePath: "src/poda/observer/observer-model.ts",
		outputDir: checkpointDir,
		runId: "poda-first-selfdev-observer-20261215-05",
		authorizationReference: "PODA-SELFDEV-OBSERVER-005",
		sourceMissionDir: "synthetic-preserved-r5",
		preservedEvidenceManifestSha256: "f".repeat(64),
		checkpointId: "r5-test-checkpoint",
		createdAt: "2026-12-16T00:00:00.000Z",
	});
	assert.equal(checkpoint.status, "unapproved_candidate_checkpoint");
	assert.equal(checkpoint.untrusted, true);
	assert.equal(checkpoint.appliedToRepository, false);
	assert.equal(checkpoint.authorizationReactivated, false);
	assert.equal(checkpoint.sanitization.clean, true);
	assert.equal(checkpoint.compatibility.status, "partial_helpers_only_not_final_acceptance");
	assert.deepEqual([...checkpoint.compatibility.missingRequiredFinalExports], [
		"buildObserverView",
		"applyJournalEvent",
		"renderObserverTerminal",
		"renderObserverHtml",
	]);
	const validation = validatePodaUntrustedCandidateCheckpoint({
		checkpointDir,
		expectedSourceSha256: checkpoint.provenance.sourceSha256,
	});
	assert.equal(validation.valid, true, validation.reasons.join("; "));
	assert.equal(validation.sourceContent, sourceContent);
	const workspace = join(root, "future-workspace");
	mkdirSync(workspace, { recursive: true });
	assert.throws(
		() =>
			materializePodaUntrustedCandidateCheckpoint({
				checkpointDir,
				targetWorkspaceDir: workspace,
				authorized: false,
			}),
		/explicit future mission authorization/,
	);
	assert.equal(existsSync(join(workspace, "src/poda/observer/observer-model.ts")), false);
	const materialized = materializePodaUntrustedCandidateCheckpoint({
		checkpointDir,
		targetWorkspaceDir: workspace,
		authorized: true,
		expectedSourceSha256: checkpoint.provenance.sourceSha256,
	});
	assert.equal(materialized.materialized, true);
	assert.equal(materialized.untrusted, true);
	assert.equal(materialized.appliedToRepository, false);
	assert.equal(materialized.executed, false);
	assert.equal(
		readFileSync(join(workspace, "src/poda/observer/observer-model.ts"), "utf8"),
		sourceContent,
	);
	assert.equal(
		validatePodaUntrustedCandidateCheckpoint({
			checkpointDir,
			expectedSourceSha256: "0".repeat(64),
		}).valid,
		false,
	);
	// A secret/forbidden API/absolute path cannot enter a checkpoint.
	for (const badContent of [
		'const key = "AKIAZ7Q2M4X9K8P3R5T6";\nexport function known(){return 1;}\n',
		'const fs = require("fs");\nexport function known(){return 1;}\n',
		'const p = "C:\\\\Users\\\\elmas\\\\secret";\nexport function known(){return 1;}\n',
		'import fs from "node:fs";\nexport function known(){return fs;}\n',
	]) {
		const badSource = join(root, `bad-${Math.random().toString(16).slice(2)}.ts`);
		writeFileSync(badSource, badContent, "utf8");
		assert.throws(() =>
			createPodaUntrustedCandidateCheckpoint({
				sourceFile: badSource,
				relativePath: "src/poda/observer/observer-model.ts",
				outputDir: join(root, `bad-checkpoint-${Math.random().toString(16).slice(2)}`),
				runId: "r",
				authorizationReference: "a",
				sourceMissionDir: "m",
			}),
		);
	}
	assert.throws(() =>
		createPodaUntrustedCandidateCheckpoint({
			sourceFile: source,
			relativePath: "../escape.ts",
			outputDir: join(root, "bad-path-checkpoint"),
			runId: "r",
			authorizationReference: "a",
			sourceMissionDir: "m",
		}),
	);
});

test("prepare-continuity-probe prepares one small inactive reduced-budget economic-continuity test with progress preservation and verifiable continuation", async () => {
	const output = join(mkdtempSync(join(tmpdir(), "poda-continuity-probe-prepare-")), "prepared");
	const run = spawnSync(
		process.execPath,
		[
			join(process.cwd(), "dist", "src", "cli.js"),
			"poda",
			"mission",
			"prepare-continuity-probe",
			"--approved-revision",
			"c".repeat(40),
			"--source",
			process.cwd(),
			"--pi-package",
			pilotPiPackageDir,
			"--operator",
			"operator-continuity-prepare",
			"--authorize",
			"PODA-ECONOMIC-CONTINUITY-PROBE-FUTURE",
			"--output",
			output,
			"--json",
		],
		{ encoding: "utf8", timeout: 60_000 },
	);
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	const planPath = join(output, `${PODA_ECONOMIC_CONTINUITY_MISSION_ID}.plan.json`);
	const missionPath = join(output, `${PODA_ECONOMIC_CONTINUITY_MISSION_ID}.mission.json`);
	const activationPath = join(output, `${PODA_ECONOMIC_CONTINUITY_MISSION_ID}.activation-template.json`);
	const plan = JSON.parse(readFileSync(planPath, "utf8")) as {
		status: string;
		missionId: string;
		approvalPhrase: string;
		futureHumanAuthorizationRequired: boolean;
		notExecuted: boolean;
		budget: Record<string, unknown>;
		contextAdministration: { enabled: boolean; mandatoryInstructions: string[] };
		workUnitPlan: { plannedTurns: number; maxAttempts: number; turns: Array<{ workUnitId: string | null; partialCriteriaIds: string[] }> };
		progressPreservation: { required: boolean };
		pressureClassification: string;
		missionSpecSha256: string;
		activationTemplateSha256: string;
	};
	const spec = JSON.parse(readFileSync(missionPath, "utf8")) as {
		missionContract: { missionId: string; authorizedPaths: string[]; budget: Record<string, unknown> };
		turns: Array<{ workUnitId: string; prompt: string; partialCriteria: Array<{ id: string }> }>;
		contextAdministration: { enabled: boolean };
		workspace: { kind: string; initialFiles: Record<string, string> };
		executor: { maxOutputTokensPerRequest: number; reasoning: { requested: { effort: string } } };
		upstream: { mode: string; activation: unknown };
		verification: {
			criteria: {
				commands: Array<{ id: string; args: string[] }>;
				requiredFiles: Array<{ path: string; minBytes?: number; containsText?: string }>;
			};
		};
	};
	const activation = JSON.parse(readFileSync(activationPath, "utf8")) as { runId: string };
	assert.equal(plan.status, "prepared_inactive_ready_for_activation");
	assert.equal(plan.missionId, PODA_ECONOMIC_CONTINUITY_MISSION_ID);
	assert.equal(plan.approvalPhrase, PODA_ECONOMIC_CONTINUITY_APPROVAL_PHRASE);
	assert.equal(plan.pressureClassification, PODA_ECONOMIC_CONTINUITY_PRESSURE_CLASSIFICATION);
	assert.equal(plan.futureHumanAuthorizationRequired, true);
	assert.equal(plan.notExecuted, true);
	assert.deepEqual(plan.budget, PODA_ECONOMIC_CONTINUITY_BUDGET);
	assert.equal(plan.contextAdministration.enabled, true);
	assert.equal(plan.progressPreservation.required, true);
	assert.equal(plan.workUnitPlan.plannedTurns, 2);
	assert.equal(plan.workUnitPlan.maxAttempts, 2);
	assert.deepEqual(
		plan.workUnitPlan.turns.map((turn) => turn.workUnitId),
		["continuity-part-a", "continuity-final"],
	);
	assert.equal(plan.workUnitPlan.turns.every((turn) => turn.partialCriteriaIds.length > 0), true);
	assert.equal(spec.missionContract.budget.maxTurns, 2);
	assert.equal(spec.missionContract.budget.maxGrossTokens, 50_000);
	assert.equal(spec.missionContract.budget.maxNewTokens, 15_000);
	assert.equal(spec.missionContract.authorizedPaths[0], "continuity-output.txt");
	assert.equal(spec.turns.length, 2);
	assert.equal(spec.turns[0]?.prompt.includes("PART_A"), true);
	assert.equal(spec.turns[1]?.prompt.includes("PART_B"), true);
	assert.equal(spec.turns[1]?.prompt.includes("CONTINUITY_OK"), true);
	assert.equal(spec.contextAdministration.enabled, true);
	assert.equal(spec.workspace.kind, "fixture");
	assert.equal(Object.keys(spec.workspace.initialFiles).join(","), "README.md");
	assert.equal(
		Buffer.byteLength(spec.turns[0]?.prompt ?? "", "utf8") > 4000,
		true,
	);
	assert.equal(spec.turns[0]?.prompt.includes("Do not read any file before writing"), true);
	assert.equal(spec.turns[0]?.prompt.includes(PODA_ECONOMIC_CONTINUITY_UNIT1_NEUTRAL_CONTEXT), true);
	assert.equal(spec.turns[0]?.prompt.includes(PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE), true);
	assert.equal(spec.turns[1]?.prompt.includes(PODA_ECONOMIC_CONTINUITY_UNIT1_NEUTRAL_CONTEXT), false);
	assert.equal(PODA_ECONOMIC_CONTINUITY_CONTEXT_REFERENCE.includes(PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE), true);
	assert.equal(PODA_ECONOMIC_CONTINUITY_CONTEXT_REFERENCE.includes(PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE), true);
	assert.equal(PODA_ECONOMIC_CONTINUITY_CONTEXT_REFERENCE.includes(PODA_ECONOMIC_CONTINUITY_PART_B_LINE), true);
	assert.equal(PODA_ECONOMIC_CONTINUITY_CONTEXT_REFERENCE.includes(PODA_ECONOMIC_CONTINUITY_OK_LINE), true);
	assert.equal(spec.turns[1]?.prompt.includes(PODA_ECONOMIC_CONTINUITY_PART_B_LINE), true);
	assert.equal(spec.turns[1]?.prompt.includes(PODA_ECONOMIC_CONTINUITY_OK_LINE), true);
	const acceptanceCommand = spec.verification.criteria.commands.find(
		(command) => command.id === "continuity-final-acceptance",
	);
	assert.ok(acceptanceCommand);
	assert.equal(acceptanceCommand.args.join(" ").includes("PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_OK"), true);
	assert.equal(acceptanceCommand.args.join(" ").includes("PART_B behavioral continuation invalid"), true);
	assert.equal(
		spec.verification.criteria.commands.some(
			(command) =>
				command.id === "continuity-progress-test" &&
				command.args.join(" ").includes(PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE),
		),
		true,
	);
	assert.equal(spec.verification.criteria.requiredFiles[0]?.containsText, PODA_ECONOMIC_CONTINUITY_OK_LINE);
	assert.equal(spec.executor.maxOutputTokensPerRequest, 2048);
	assert.equal(spec.executor.reasoning.requested.effort, "off");
	assert.equal(spec.upstream.mode, "real_provider");
	assert.equal(spec.upstream.activation, null);
	assert.equal(activation.runId, "PENDING_RUN_ID");
	assert.equal(
		plan.missionSpecSha256,
		createHash("sha256").update(readFileSync(missionPath)).digest("hex"),
	);
	assert.equal(PODA_ECONOMIC_CONTINUITY_POLICY.policyVersion, "poda-economic-continuity-probe/v1");
	assert.equal(PODA_ECONOMIC_CONTINUITY_POLICY.progressPreservationRequired, true);
	assert.equal(PODA_ECONOMIC_CONTINUITY_POLICY.contextAdministrationRequired, true);
	// Inactive preparation never creates a real authorization artifact or runs the mission.
	assert.equal(existsSync(join(output, "bound")), false);
	assert.equal(existsSync(join(output, "missions")), false);
	assert.equal(typeof PODA_R5_CANDIDATE_ORIGINAL_SHA256, "string");
});

test("observer prepare accepts --r5-checkpoint, materializes the untrusted candidate and records mission authorization metadata", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-observer-r6-prepare-"));
	const source = join(root, "observer-model.ts");
	const sourceContent = [
		"/** Passive pure helper foundation. */",
		'import type { PodaObserverKnown } from "../poda-observer-contract.js";',
		"export function known<T>(value: T): PodaObserverKnown<T> { return { known: true, value }; }",
		"export function unknown<T>(): PodaObserverKnown<T> { return { known: false, value: null }; }",
		"",
	].join("\n");
	writeFileSync(source, sourceContent, "utf8");
	const checkpointDir = join(root, "checkpoint");
	const checkpoint = createPodaUntrustedCandidateCheckpoint({
		sourceFile: source,
		relativePath: "src/poda/observer/observer-model.ts",
		outputDir: checkpointDir,
		runId: "poda-first-selfdev-observer-20261216-06",
		authorizationReference: "PODA-SELFDEV-OBSERVER-006",
		sourceMissionDir: "synthetic-preserved-r5",
		preservedEvidenceManifestSha256: "f".repeat(64),
		checkpointId: "r6-prepare-test-checkpoint",
		createdAt: "2026-12-16T00:00:00.000Z",
	});
	const output = join(root, "prepared");
	const run = spawnSync(
		process.execPath,
		[
			join(process.cwd(), "dist", "src", "cli.js"),
			"poda",
			"mission",
			"prepare",
			"--approved-revision",
			"b".repeat(40),
			"--source",
			process.cwd(),
			"--dependencies",
			join(process.cwd(), "node_modules"),
			"--pi-package",
			pilotPiPackageDir,
			"--operator",
			"operator-r6-test",
			"--authorize",
			"PODA-SELFDEV-OBSERVER-006",
			"--r5-checkpoint",
			checkpointDir,
			"--output",
			output,
			"--json",
		],
		{ encoding: "utf8", timeout: 60_000 },
	);
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	const plan = JSON.parse(
		readFileSync(join(output, "poda-first-selfdev-readonly-observer.plan.json"), "utf8"),
	) as {
		untrustedCandidateCheckpoint: {
			checkpointId: string;
			sourceSha256: string;
			artifactSha256: string;
			relativePath: string;
			authorizedForMission: boolean;
			untrusted: boolean;
		} | null;
		sanitizedWorkspace: { valid: boolean; derivedDataClass: string };
	};
	const spec = JSON.parse(
		readFileSync(join(output, "poda-first-selfdev-readonly-observer.mission.json"), "utf8"),
	) as {
		untrustedCandidateCheckpoint?: {
			sourceSha256: string;
			artifactSha256: string;
			relativePath: string;
			authorizedForMission: boolean;
			untrusted: boolean;
		};
		turns: Array<{ prompt: string }>;
	};
	assert.equal(plan.sanitizedWorkspace.valid, true);
	assert.equal(plan.sanitizedWorkspace.derivedDataClass, "D0");
	assert.equal(plan.untrustedCandidateCheckpoint?.checkpointId, checkpoint.checkpointId);
	assert.equal(plan.untrustedCandidateCheckpoint?.sourceSha256, checkpoint.provenance.sourceSha256);
	assert.equal(plan.untrustedCandidateCheckpoint?.artifactSha256, checkpoint.artifactSha256);
	assert.equal(plan.untrustedCandidateCheckpoint?.relativePath, "src/poda/observer/observer-model.ts");
	assert.equal(plan.untrustedCandidateCheckpoint?.authorizedForMission, true);
	assert.equal(plan.untrustedCandidateCheckpoint?.untrusted, true);
	assert.equal(spec.untrustedCandidateCheckpoint?.sourceSha256, checkpoint.provenance.sourceSha256);
	assert.equal(spec.untrustedCandidateCheckpoint?.artifactSha256, checkpoint.artifactSha256);
	assert.equal(spec.untrustedCandidateCheckpoint?.authorizedForMission, true);
	assert.equal(spec.untrustedCandidateCheckpoint?.untrusted, true);
	assert.match(spec.turns[0].prompt, /mission-authorized untrusted partial checkpoint/);
	assert.equal(
		readFileSync(join(output, "workspace", "src", "poda", "observer", "observer-model.ts"), "utf8"),
		sourceContent,
	);
	const badCheckpointDir = join(root, "bad-checkpoint");
	mkdirSync(badCheckpointDir, { recursive: true });
	const badOutput = join(root, "prepared-bad");
	const badRun = spawnSync(
		process.execPath,
		[
			join(process.cwd(), "dist", "src", "cli.js"),
			"poda",
			"mission",
			"prepare",
			"--approved-revision",
			"b".repeat(40),
			"--source",
			process.cwd(),
			"--dependencies",
			join(process.cwd(), "node_modules"),
			"--pi-package",
			pilotPiPackageDir,
			"--r5-checkpoint",
			badCheckpointDir,
			"--output",
			badOutput,
			"--json",
		],
		{ encoding: "utf8", timeout: 60_000 },
	);
	assert.notEqual(badRun.status, 0);
});
