import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "../src/lab.js";
import { buildPodaV01DemoMission } from "../src/poda/p07-5-mission-fixtures.js";
import {
	runPodaV01Mission,
	type PodaV01MissionResult,
} from "../src/poda/p07-5-mission-runtime.js";
import { podaDockerProbe } from "./poda-docker-probe.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

const PI_PACKAGE_DIR = (() => {
	try {
		return resolvePilotsPiPackageDir();
	} catch {
		return "<PI_PACKAGE_DIR>";
	}
})();

function makeVerifierRepo(root: string) {
	const repo = join(root, "verifier-repo");
	mkdirSync(join(repo, "verifier"), { recursive: true });
	cpSync(join(process.cwd(), "src", "poda", "verifier", "p07-5-candidate-executor.cjs"), join(repo, "verifier", "p07-5-candidate-executor.cjs"));
	cpSync(join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"), join(repo, "verifier", "p07-5-protected-evaluator.cjs"));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	execFileSync("git", ["add", "."], { cwd: repo });
	execFileSync("git", ["-c", "user.name=poda-test", "-c", "user.email=poda@example.invalid", "commit", "-qm", "verifier artifacts"], { cwd: repo });
	const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
	return {
		verifiedHash: "b".repeat(64),
		repo,
		sha,
		ref: "poda-p07-5-test-approved",
		candidatePath: "verifier/p07-5-candidate-executor.cjs",
		evaluatorPath: "verifier/p07-5-protected-evaluator.cjs",
	};
}

function commonOptions(root: string) {
	const verifier = makeVerifierRepo(root);
	return {
		verifierRepoRoot: verifier.repo,
		approvedRevisionRef: verifier.ref,
		approvedRevisionSha: verifier.sha,
		candidateExecutorArtifactPath: verifier.candidatePath,
		evaluatorArtifactPath: verifier.evaluatorPath,
		piPackageDir: PI_PACKAGE_DIR,
		operatorId: "operator-test",
		authorizationReference: "P07.5-TEST-001",
		imageTag: "node:24",
	};
}

function asResult(value: PodaV01MissionResult | { status: string }): PodaV01MissionResult {
	assert.notEqual(value.status, "rejected");
	return value as PodaV01MissionResult;
}

test("scenario 10: controller checkpoint transition to a fresh session preserves progress and independent verification records verified recovery", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip(version.out);
	const root = mkdtempSync(join(tmpdir(), "poda-economic-continuity-"));
	const options = commonOptions(root);
	const missionId = "poda-economic-continuity-scenario10";
	const base = buildPodaV01DemoMission({
		...options,
		missionId,
		budgetOverride: {
			maxTurns: 2,
			maxGenerativeProcesses: 2,
			maxGrossTokens: 40000,
			maxNewTokens: 12500,
			maxWallClockMs: 180000,
			maxNativeActivityEvents: 40,
		},
		turnsOverride: [{ prompt: "Create observer-output.txt with the authorized completed content." }],
	});
	const baseWorkspace = {
		...base.workspace,
		kind: "fixture" as const,
		initialFiles: {
			"README.md": `PODA v0.1 fictional mission workspace. Only observer-output.txt is authorized.\n${"context-reference-line ".repeat(260)}\n`,
		},
	};
	const mandatoryInstructions = [
		"authorized paths: observer-output.txt",
		"no auto-apply or auto-merge",
		"service_window_unpinned",
	];
	const spec = {
		...base,
		missionContract: {
			...base.missionContract,
			missionId,
			objective: "Complete observer-output.txt across an economically necessary checkpoint transition.",
			acceptanceCriteria: [
				"observer-output.txt contains PODA_OBSERVER_V01.",
				"Progress and mandatory instructions survive a controller checkpoint transition.",
				"Independent verification passes after the transition.",
			],
		},
		turns: [
			{
				prompt: "Create observer-output.txt with the authorized completed content.",
				workUnitId: "observer-output-writer",
				criterionRef: "observer-output-content",
				responsibility: "Write observer-output.txt",
				minimumOutputTokens: 512,
			},
		],
		contextAdministration: {
			enabled: true,
			defaultMinimumOutputTokens: 512,
			mandatoryInstructions,
		},
		supervisedCycle: { enabled: true, maxAttempts: 2, maxFeedbackChars: 1200 },
		executor: { ...base.executor, maxOutputTokensPerRequest: 1024 },
		workspace: baseWorkspace,
		upstream: {
			mode: "fake_script" as const,
			script: [
				{
					type: "tool_calls" as const,
					toolCalls: [
						{
							id: "call_read_context",
							name: "read",
							arguments: { path: "README.md" },
						},
					],
					usage: { input: 100, cached: 0, output: 20 },
				},
				{
					type: "tool_calls" as const,
					toolCalls: [
						{
							id: "call_write_partial",
							name: "write",
							arguments: { path: "observer-output.txt", content: "PARTIAL_OUTPUT" },
						},
					],
					usage: { input: 100, cached: 0, output: 20 },
				},
				{
					type: "tool_calls" as const,
					toolCalls: [
						{
							id: "call_read_truncated",
							name: "read",
							arguments: { path: "README.md" },
						},
					],
					finishReason: "length" as const,
					usage: { input: 60, cached: 0, output: 30 },
				},
				{
					type: "message" as const,
					text: "Attempt 1 ended with a truncated tool call and incomplete output.",
					usage: { input: 80, cached: 0, output: 10 },
				},
				{
					type: "tool_calls" as const,
					toolCalls: [
						{
							id: "call_write_complete",
							name: "write",
							arguments: { path: "observer-output.txt", content: "PODA_OBSERVER_V01" },
						},
					],
					usage: { input: 120, cached: 0, output: 24 },
				},
				{ type: "message" as const, text: "Transition continuation completed the unit.", usage: { input: 30, cached: 0, output: 8 } },
			],
			cacheSimulated: true as const,
		},
	};
	const result = asResult(
		await runPodaV01Mission({
			spec,
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			missionRootDir: join(root, "missions"),
		}),
	);
	const decisionSummary = result.contextAdministration?.decisions.map((decision) => ({
		action: decision.action,
		technical: decision.technical,
		economic: decision.economic,
		reducedContext: decision.reducedContext,
		reasons: decision.reasons,
	}));
	assert.equal(
		result.status,
		"completed",
		`${result.reasons.join("; ")}\ndecisions=${JSON.stringify(decisionSummary)}\nrequests=${JSON.stringify(result.broker.requests.map((request) => ({ status: request.status, bodyBytes: request.bodyBytes, reason: request.reason })))}`,
	);
	assert.equal(result.verification?.passed, true);
	const decisions = result.contextAdministration?.decisions ?? [];
	assert.equal(decisions.length, 2);
	assert.equal(decisions[0]?.action, "continue_session");
	assert.equal(decisions[1]?.action, "reduce_context");
	assert.equal(decisions[1]?.reducedContext?.accepted, true);
	assert.equal(result.contextAdministration?.checkpoints.length, 1);
	const checkpointMeta = result.contextAdministration!.checkpoints[0]!;
	assert.equal(checkpointMeta.controllerOwnedWrite, true);
	assert.equal(checkpointMeta.memorySource, "local_checkpoint");
	assert.match(String(checkpointMeta.limitation), /Engram/);
	assert.equal(checkpointMeta.mandatoryInstructionsRetained, true);
	assert.equal(checkpointMeta.handoffCoverageComplete, true);
	assert.equal(checkpointMeta.mandatoryInstructionsRetainedInHandoff, true);
	assert.match(String(checkpointMeta.handoffArtifactSha256), /^[0-9a-f]{64}$/);
	assert.ok(checkpointMeta.file && existsSync(checkpointMeta.file));
	const checkpointDoc = JSON.parse(readFileSync(checkpointMeta.file!, "utf8")) as {
		objective: string;
		completedWork: string[];
		pendingWork: string[];
		fileStates: Array<{ path: string; sha256: string | null }>;
		mandatoryInstructions: string[];
		renderedContext: string;
	};
	assert.match(checkpointDoc.objective, /observer-output\.txt/);
	assert.ok(checkpointDoc.fileStates.some((file) => file.path === "observer-output.txt"));
	assert.deepEqual(checkpointDoc.mandatoryInstructions, mandatoryInstructions);
	for (const instruction of mandatoryInstructions) {
		assert.equal(checkpointDoc.renderedContext.includes(instruction), true);
	}
	assert.equal(result.turns.length, 2);
	assert.notEqual(result.turns[0]?.nativeSessionId, result.turns[1]?.nativeSessionId);
	assert.equal(result.containers.length, 2);
	assert.equal(result.containers.every((container) => container.containerRemoved), true);
	assert.equal(result.contextAdministration?.piLimitation.includes("new explicit authorization"), true);
	const ledger = result.causalRecoveryLedger;
	assert.ok(ledger);
	const recoveredError = ledger.errors.find((entry) => entry.kind === "truncated_tool_call");
	assert.ok(recoveredError === undefined || recoveredError.status === "recovery_verified");
	if (recoveredError) {
		assert.equal(recoveredError.linkedEvidence.criterionVerified, true);
		assert.ok(recoveredError.linkedEvidence.independentEvidenceRefs.length > 0);
	}
	assert.equal(ledger.terminalConditions.at(-1)?.immediateCause.kind, "criteria_satisfied");
});
