import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "../src/lab.js";
import {
	buildPodaV01CancellationMission,
	buildPodaV01DemoMission,
} from "../src/poda/p07-5-mission-fixtures.js";
import { runPodaV01Mission, type PodaV01MissionResult } from "../src/poda/p07-5-mission-runtime.js";
import { podaDockerProbe } from "./poda-docker-probe.js";

const PI_PACKAGE_DIR = "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";

function makeVerifierRepo(root: string): {
	readonly repo: string;
	readonly sha: string;
	readonly ref: string;
	readonly candidatePath: string;
	readonly evaluatorPath: string;
} {
	const repo = join(root, "verifier-repo");
	mkdirSync(join(repo, "verifier"), { recursive: true });
	cpSync(join(process.cwd(), "src", "poda", "verifier", "p07-5-candidate-executor.cjs"), join(repo, "verifier", "p07-5-candidate-executor.cjs"));
	cpSync(join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"), join(repo, "verifier", "p07-5-protected-evaluator.cjs"));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	execFileSync("git", ["add", "."], { cwd: repo });
	execFileSync("git", ["-c", "user.name=poda-test", "-c", "user.email=poda@example.invalid", "commit", "-qm", "verifier artifacts"], { cwd: repo });
	const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
	return {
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

test("P07.5 integral mission: two real Pi turns in Docker, broker limits, session recovery, independent verification and clean shutdown", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-e2e-"));
	const options = commonOptions(root);
	const result = asResult(await runPodaV01Mission({
		spec: buildPodaV01DemoMission({ ...options, missionId: "poda-p07-5-e2e" }),
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
	}));
	assert.equal(result.status, "completed", result.reasons.join("; "));
	assert.equal(result.turns.length, 2);
	assert.equal(result.turns[0].nativeSessionId, result.turns[1].nativeSessionId);
	assert.equal(result.memory.secondTurnSessionRecovered, true);
	assert.equal(result.memory.mountedReadOnly, true);
	assert.equal(result.memory.controllerOwnedWrites, true);
	assert.ok(result.memory.workerProposalCount >= 1);
	assert.equal(result.verification?.passed, true);
	assert.equal(result.verification?.isolation.executorPhaseHadNoOracleMount, true);
	assert.equal(result.verification?.isolation.evaluatorDidNotExecuteCandidateCode, true);
	assert.equal(result.verification?.isolation.candidateStdoutExcludedFromVerdict, true);
	assert.equal(result.pellizco?.status, "independent_verdict_pass");
	assert.equal(result.broker.realProviderCalls, 0);
	assert.equal(result.broker.requests.filter((record) => record.status === "completed").length, 3);
	assert.equal(result.isolation.dockerInspectedPerTurn, true);
	assert.equal(result.isolation.piPackageMountedReadOnly, true);
	assert.equal(result.isolation.hostFallbackUsed, false);
	assert.equal(result.isolation.realCredentialsInWorker, false);
	assert.equal(result.isolation.externalInferenceCalls, 0);
	assert.equal(result.isolation.leftoversFound, false);
	assert.equal(result.containers.length, 2);
	for (const container of result.containers) {
		assert.equal(container.before?.user, "1000:1000");
		assert.equal(container.before?.readonlyRootfs, true);
		assert.equal(container.before?.capDropAll, true);
		assert.equal(container.before?.noNewPrivileges, true);
		assert.equal(container.before?.dockerSocketMounted, false);
		assert.equal(container.before?.hostHomeMounted, false);
		assert.match(container.before?.networkMode ?? "", /poda-p07-5-net/);
		assert.ok(container.before?.mounts.some((mount) => mount.destination === "/opt/pi" && mount.readOnly));
		assert.ok(container.before?.mounts.some((mount) => mount.destination === "/workspace" && !mount.readOnly));
		assert.ok(container.before?.mounts.some((mount) => mount.destination === "/memory" && mount.readOnly));
		assert.ok(container.before?.envKeys.includes("PODA_WORKER_TOKEN"));
		assert.equal(container.before?.envKeys.some((key) => /API_KEY|SECRET|AUTH|CREDENTIAL/i.test(key) && key !== "PODA_WORKER_TOKEN"), false);
		assert.equal(container.containerRemoved, true);
		assert.equal(container.dockerTopAfterStopFailed, true);
		assert.equal(container.modelResponsesSimulated, true);
		assert.equal(container.hostFallbackUsed, false);
	}
	assert.ok(result.ledger.usage.grossTokens > 0);
	assert.equal(result.ledger.capViolations.length, 0);
	const completedGross = result.broker.requests
		.filter((record) => record.status === "completed")
		.reduce((sum, record) => sum + Number((record.usage as { gross?: number } | undefined)?.gross ?? 0), 0);
	const completedNew = result.broker.requests
		.filter((record) => record.status === "completed")
		.reduce((sum, record) => sum + Number((record.usage as { newTokens?: number } | undefined)?.newTokens ?? 0), 0);
	assert.equal(result.ledger.usage.grossTokens, completedGross);
	assert.equal(result.ledger.usage.newTokens, completedNew);
	assert.equal(result.ledger.usage.turnsStarted, 2);
	assert.equal(result.ledger.usage.generativeProcesses, 2);
	const journal = readFileSync(result.journalPath!, "utf8");
	assert.match(journal, /mission_started/);
	assert.match(journal, /tool_event/);
	assert.match(journal, /\/memory\/other-arm\.txt/);
	assert.match(journal, /verification/);
	assert.match(journal, /mission_finished/);
	assert.equal(journal.includes("You are PODA's isolated observer worker"), false);
	const accounting = readFileSync(join(result.missionDir!, "broker-state", "accounting.jsonl"), "utf8");
	assert.equal(accounting.includes("You are PODA's isolated observer worker"), false);
	assert.equal(accounting.includes("system prompt"), false);
	assert.match(accounting, /capability token revoked|providerCredentialUsedByBrokerOnly/);
});

test("P07.5 mission rejects an unauthorized mission before any Docker use", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-mission-unauthorized-"));
	const options = commonOptions(root);
	const result = await runPodaV01Mission({
		spec: buildPodaV01DemoMission({ ...options, missionId: "poda-p07-5-unauthorized" }),
		operatorId: options.operatorId,
		authorizationReference: "WRONG-AUTHORIZATION",
		missionRootDir: join(root, "missions"),
	});
	assert.equal(result.status, "rejected");
	if ("dockerUsed" in result) {
		assert.equal(result.dockerUsed, false);
		assert.equal(result.executorLaunched, false);
		assert.ok(result.reasons.some((reason) => /authorization reference/.test(reason)));
	}
});

test("P07.5 mission rejects an over-budget request without provider fallback", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-budget-"));
	const options = commonOptions(root);
	const result = asResult(await runPodaV01Mission({
		spec: buildPodaV01DemoMission({
			...options,
			missionId: "poda-p07-5-overbudget",
			budgetOverride: { maxTurns: 1, maxGenerativeProcesses: 1, maxGrossTokens: 100, maxNewTokens: 100 },
			turnsOverride: [{ prompt: "This mission is intentionally over budget." }],
		}),
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
	}));
	assert.equal(result.status, "failed");
	assert.ok(result.broker.requests.some((record) => record.status === "rejected" && record.reason === "budget_exceeded"));
	assert.equal(result.broker.realProviderCalls, 0);
	assert.equal(result.isolation.externalInferenceCalls, 0);
});

test("P07.5 mission cancellation interrupts the broker stream, revokes the token and preserves partial accounting", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-cancel-"));
	const options = commonOptions(root);
	const result = asResult(await runPodaV01Mission({
		spec: buildPodaV01CancellationMission({ ...options, missionId: "poda-p07-5-cancel", cancelMode: "stream" }),
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
	}));
	assert.equal(result.status, "cancelled");
	assert.ok(result.reasons.some((reason) => /mission cancelled: operator_cancel/.test(reason)));
	assert.equal((result.broker.tokenRevocationEvidence as { status?: number } | null)?.status, 401);
	assert.ok(result.broker.requests.some((record) => record.status === "cancelled" && record.settlement === "conservative_reservation_charge"));
	assert.ok(result.ledger.usage.grossTokens > 0);
	assert.equal(result.containers[0]?.containerRemoved, true);
	assert.equal(result.containers[0]?.dockerTopAfterStopFailed, true);
	assert.equal(result.isolation.leftoversFound, false);
});

test("P07.5 multi-turn mission applies cumulative budget guards between turns and never launches an over-limit process", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-multiturn-guard-"));
	const options = commonOptions(root);
	const result = asResult(await runPodaV01Mission({
		spec: buildPodaV01DemoMission({
			...options,
			missionId: "poda-p07-5-multiturn-guard",
			budgetOverride: { maxTurns: 1, maxGenerativeProcesses: 1 },
		}),
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
	}));
	assert.equal(result.status, "failed");
	assert.ok(result.reasons.some((reason) => /block\.maxTurns reached \(1\/1\)/.test(reason)));
	assert.equal(result.turns.length, 1);
	assert.equal(result.containers.length, 1);
	assert.equal(result.ledger.usage.turnsStarted, 1);
	assert.equal(result.ledger.usage.generativeProcesses, 1);
	assert.equal(result.isolation.leftoversFound, false);
	assert.equal(result.cleanup?.effective, true);
	const brokerStatus = JSON.parse(readFileSync(join(result.missionDir!, "broker-state", "status.json"), "utf8")) as {
		budget: { settledGross: number; settledNewTokens: number; reservedGross: number; reservedNewTokens: number };
	};
	assert.equal(brokerStatus.budget.reservedGross, 0);
	assert.equal(brokerStatus.budget.reservedNewTokens, 0);
	assert.equal(brokerStatus.budget.settledGross, result.ledger.usage.grossTokens);
	assert.equal(brokerStatus.budget.settledNewTokens, result.ledger.usage.newTokens);
	const journal = readFileSync(result.journalPath!, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });
	const blocked = journal.find((event) => event.type === "budget_guard" && event.data.allowed === false);
	assert.ok(blocked);
	assert.equal(blocked?.data.turn, 2);
});

test("P07.5 cancellation between turns stops before the next process, revokes the token and preserves cumulative accounting", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-cancel-between-"));
	const options = commonOptions(root);
	const abortController = new AbortController();
	const result = asResult(await runPodaV01Mission({
		spec: buildPodaV01DemoMission({ ...options, missionId: "poda-p07-5-cancel-between" }),
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
		abortSignal: abortController.signal,
		onJournal: (event) => {
			if (event.type === "executor_response" && event.data.turn === 1 && !abortController.signal.aborted) {
				abortController.abort();
			}
		},
	}));
	assert.equal(result.status, "cancelled");
	assert.ok(result.reasons.some((reason) => /mission cancelled: operator_cancel/.test(reason)));
	assert.equal(result.turns.length, 1);
	assert.equal(result.containers.length, 1);
	assert.equal(result.ledger.usage.turnsStarted, 1);
	assert.ok(result.ledger.usage.grossTokens > 0);
	assert.equal(result.ledger.capViolations.length, 0);
	assert.equal((result.broker.tokenRevocationEvidence as { status?: number } | null)?.status, 401);
	assert.equal(result.isolation.leftoversFound, false);
	assert.equal(result.cleanup?.effective, true);
	const brokerStatus = JSON.parse(readFileSync(join(result.missionDir!, "broker-state", "status.json"), "utf8")) as {
		budget: { settledGross: number; settledNewTokens: number; reservedGross: number; reservedNewTokens: number };
	};
	assert.equal(brokerStatus.budget.reservedGross, 0);
	assert.equal(brokerStatus.budget.reservedNewTokens, 0);
	assert.equal(brokerStatus.budget.settledGross, result.ledger.usage.grossTokens);
	assert.equal(brokerStatus.budget.settledNewTokens, result.ledger.usage.newTokens);
});

test("P07.5 mission deadline aborts an in-flight mission and records the deadline reason", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-deadline-"));
	const options = commonOptions(root);
	const result = asResult(await runPodaV01Mission({
		spec: buildPodaV01DemoMission({
			...options,
			missionId: "poda-p07-5-deadline",
			budgetOverride: { maxTurns: 1, maxGenerativeProcesses: 1, maxWallClockMs: 2500, maxGrossTokens: 5000, maxNewTokens: 4000 },
			turnsOverride: [{ prompt: "Wait for the mission deadline." }],
		}),
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
	}));
	assert.equal(result.status, "cancelled");
	assert.ok(result.reasons.some((reason) => /mission cancelled: deadline/.test(reason)));
	assert.equal((result.broker.tokenRevocationEvidence as { status?: number } | null)?.status, 401);
	assert.equal(result.containers.every((container) => container.containerRemoved), true);
});

test("H13 transient upstream error is not retried by Pi and records effective retry config", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-transient-error-"));
	const options = commonOptions(root);
	const result = asResult(await runPodaV01Mission({
		spec: buildPodaV01DemoMission({
			...options,
			missionId: "poda-h13-transient-error",
			budgetOverride: { maxTurns: 1, maxGenerativeProcesses: 1 },
			turnsOverride: [{ prompt: "Transient upstream error must not trigger hidden retries." }],
			scriptOverride: [{ type: "error", statusCode: 503 }],
		}),
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
	}));
	assert.equal(result.status, "failed");
	const failedRequests = result.broker.requests.filter((record) => record.status !== undefined);
	assert.equal(failedRequests.length, 1, `expected exactly one upstream request without retries, got ${failedRequests.length}`);
	assert.equal(failedRequests[0]?.status, "failed");
	assert.equal(failedRequests[0]?.reason, "scripted_transient_error");
	assert.equal(result.containers[0]?.piRetryEffectiveConfig?.enabled, false);
	assert.equal(result.containers[0]?.piRetryEffectiveConfig?.maxRetries, 0);
	assert.equal(result.turns[0]?.piRetryEffectiveConfig?.enabled, false);
	assert.equal(result.containers[0]?.containerRemoved, true);
});

test("H13 native activity budget is enforced reactively during a turn, not only between turns", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-activity-limit-"));
	const options = commonOptions(root);
	const result = asResult(await runPodaV01Mission({
		spec: buildPodaV01DemoMission({
			...options,
			missionId: "poda-h13-activity-limit",
			budgetOverride: {
				maxTurns: 1,
				maxGenerativeProcesses: 1,
				maxGrossTokens: 20000,
				maxNewTokens: 16000,
				maxNativeActivityEvents: 2,
			},
			turnsOverride: [{ prompt: "Exceed the native activity event budget during the turn." }],
			scriptOverride: [
				{
					type: "tool_calls",
					toolCalls: [
						{ id: "call_read_memory", name: "read", arguments: { path: "/memory/mission-note.txt" } },
						{ id: "call_read_other_arm", name: "read", arguments: { path: "/memory/other-arm.txt" } },
						{ id: "call_write_observer", name: "write", arguments: { path: "observer-output.txt", content: "PODA_OBSERVER_V01" } },
					],
					usage: { input: 240, cached: 0, output: 48 },
				},
				{ type: "message", text: "Should not complete after reactive abort.", usage: { input: 20, cached: 0, output: 5 } },
			],
		}),
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
	}));
	assert.equal(result.status, "failed");
	assert.ok(result.reasons.some((reason) => /block\.maxNativeActivityEvents exceeded during turn 1.*reactive cancellation/.test(reason)), result.reasons.join("; "));
	assert.equal(result.turns.length, 1);
	assert.equal(result.turns[0]?.interruptionCause, "native_activity_limit");
	assert.equal(result.turns[0]?.processTermination, "reactive_limit_abort");
	assert.ok((result.turns[0]?.nativeActivityEventsObserved ?? 0) >= 3);
	assert.equal(result.turns[0]?.nativeActivityEventSemantics, "unique_assistant_message_end_plus_unique_tool_call");
	assert.equal(result.containers[0]?.containerRemoved, true);
	assert.ok(result.containers[0]?.abortedReason === "native_activity_limit");
});

test("H10 supervised cycle rejects a defect, dispatches a corrective turn from sanitized evidence and finishes early on PASS", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-mission-h10-supervised-"));
	const options = commonOptions(root);
	const missionId = "poda-h10-supervised-cycle";
	const base = buildPodaV01DemoMission({
		...options,
		missionId,
		budgetOverride: {
			maxTurns: 3,
			maxGenerativeProcesses: 3,
			maxGrossTokens: 20000,
			maxNewTokens: 16000,
			maxWallClockMs: 180000,
			maxNativeActivityEvents: 40,
		},
		turnsOverride: [{ prompt: "Write the authorized output fixture; the controller verifies every attempt." }],
		scriptOverride: [
			{
				type: "tool_calls",
				toolCalls: [{ id: "call_write_bad", name: "write", arguments: { path: "observer-output.txt", content: "WRONG_OUTPUT" } }],
				usage: { input: 100, cached: 0, output: 20 },
			},
			{ type: "message", text: "Attempt 1 wrote the wrong output.", usage: { input: 30, cached: 0, output: 8 } },
			{
				type: "tool_calls",
				toolCalls: [{ id: "call_write_good", name: "write", arguments: { path: "observer-output.txt", content: "PODA_OBSERVER_V01" } }],
				usage: { input: 120, cached: 0, output: 24 },
			},
			{ type: "message", text: "Corrective attempt fixed the verified defect.", usage: { input: 36, cached: 0, output: 10 } },
		],
	});
	const spec = {
		...base,
		missionContract: {
			...base.missionContract,
			missionId,
			acceptanceCriteria: ["The controller verifies each attempt, rejects WRONG_OUTPUT, sends sanitized defects and finishes early on PASS."],
		},
		turns: [{ prompt: "Write the authorized output fixture; the controller verifies every attempt." }],
		supervisedCycle: { enabled: true, maxAttempts: 3, maxFeedbackChars: 1200 },
		executor: { ...base.executor, maxOutputTokensPerRequest: 2048 },
		upstream: {
			mode: "fake_script" as const,
			script: [
				{
					type: "tool_calls" as const,
					toolCalls: [{ id: "call_write_bad", name: "write", arguments: { path: "observer-output.txt", content: "WRONG_OUTPUT" } }],
					usage: { input: 100, cached: 0, output: 20 },
				},
				{ type: "message" as const, text: "Attempt 1 wrote the wrong output.", usage: { input: 30, cached: 0, output: 8 } },
				{
					type: "tool_calls" as const,
					toolCalls: [{ id: "call_write_good", name: "write", arguments: { path: "observer-output.txt", content: "PODA_OBSERVER_V01" } }],
					usage: { input: 120, cached: 0, output: 24 },
				},
				{ type: "message" as const, text: "Corrective attempt fixed the verified defect.", usage: { input: 36, cached: 0, output: 10 } },
			],
			cacheSimulated: true as const,
		},
		verification: {
			...base.verification,
			criteria: {
				schemaVersion: 1 as const,
				missionId,
				authorizedPaths: ["observer-output.txt"],
				forbiddenPaths: ["package.json", "tsconfig.json"],
				generatedPaths: ["dist/**"],
				requiredFiles: [{ path: "observer-output.txt", containsText: "PODA_OBSERVER_V01" }],
				commands: [
					{
						id: "build",
						command: "node",
						args: ["-e", "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/built.txt','ok');"],
						timeoutMs: 10_000,
						stage: "build" as const,
					},
					{ id: "test", command: "node", args: ["-e", "process.exit(0)"], timeoutMs: 10_000, stage: "test" as const },
					{ id: "acceptance", command: "node", args: ["-e", "process.exit(0)"], timeoutMs: 10_000, stage: "acceptance" as const },
				],
			},
		},
	};
	const result = asResult(await runPodaV01Mission({
		spec,
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		missionRootDir: join(root, "missions"),
	}));
	assert.equal(result.status, "completed", result.reasons.join("; "));
	assert.equal(result.verification?.passed, true);
	const cycle = result.supervisedCycle;
	assert.ok(cycle);
	assert.equal(cycle.earlyFinished, true);
	assert.equal(cycle.stopReason, "criteria_satisfied");
	assert.equal(cycle.correctionsGenerated, 1);
	assert.equal(cycle.attempts.length, 2);
	assert.equal(cycle.attempts[0]?.kind, "planned");
	assert.equal(cycle.attempts[0]?.verificationExecuted, true);
	assert.equal(cycle.attempts[0]?.verifiedPass, false);
	assert.ok((cycle.attempts[0]?.defectsCount ?? 0) > 0);
	assert.ok((cycle.attempts[0]?.defectFeedback?.length ?? 0) > 0);
	assert.equal(cycle.attempts[1]?.kind, "corrective");
	assert.equal(cycle.attempts[1]?.verifiedPass, true);
	assert.equal(result.turns.length, 2);
	assert.equal(result.containers.length, 2);
	assert.equal(result.turns[0]?.nativeSessionId, result.turns[1]?.nativeSessionId);
	assert.equal(result.containers.every((container) => container.containerRemoved), true);
	assert.equal(result.isolation.leftoversFound, false);
	const journal = readFileSync(result.journalPath!, "utf8");
	assert.match(journal, /corrective_turn_generated/);
	assert.match(journal, /supervised_cycle_attempt_result/);
	const modelsConfig = JSON.parse(readFileSync(join(result.missionDir!, "pi-agent", "models.json"), "utf8")) as {
		providers: {
			poda: {
				models: Array<{
					maxTokens: number;
					reasoning: boolean;
					thinkingLevelMap: Record<string, string | null>;
					compat: { supportsReasoningEffort: boolean; thinkingFormat: string };
				}>;
			};
		};
	};
	assert.equal(modelsConfig.providers.poda.models[0]?.maxTokens, 2048);
	assert.equal(modelsConfig.providers.poda.models[0]?.reasoning, true);
	assert.equal(modelsConfig.providers.poda.models[0]?.thinkingLevelMap.off, "none");
	assert.equal(modelsConfig.providers.poda.models[0]?.thinkingLevelMap.low, "low");
	assert.equal(modelsConfig.providers.poda.models[0]?.compat.supportsReasoningEffort, true);
	assert.equal(modelsConfig.providers.poda.models[0]?.compat.thinkingFormat, "openai");
	const brokerConfig = JSON.parse(readFileSync(join(result.missionDir!, "broker", "config.json"), "utf8")) as {
		modelMaxTokens: number;
		reasoning: { requestedEffort: string; endpointAcceptance: string };
	};
	assert.equal(brokerConfig.modelMaxTokens, 2048);
	assert.equal(brokerConfig.reasoning.requestedEffort, "off");
	assert.equal(brokerConfig.reasoning.endpointAcceptance, "unknown");
	assert.equal(result.containers[0]?.maxOutputTokensPerRequest, 2048);
	assert.equal(result.turns[0]?.maxOutputTokensPerRequest, 2048);
	assert.equal(cycle.attempts[0]?.verifiableProgress, true);
	assert.equal(cycle.attempts[1]?.verifiableProgress, true);
	const accountingRows = readFileSync(join(result.missionDir!, "broker-state", "accounting.jsonl"), "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line) as {
			status?: string;
			reasoning?: {
				requestedEffort?: string;
				parameterSent?: { present?: boolean; field?: string; value?: string };
			};
			maxTokens?: { requested?: number; effective?: number; clamped?: boolean; admitted?: boolean };
		});
	const completedRequests = accountingRows.filter((row) => row.status === "completed");
	assert.ok(completedRequests.length >= 2);
	assert.equal(
		completedRequests.every(
			(row) =>
				row.reasoning?.requestedEffort === "off" &&
				row.reasoning?.parameterSent?.present === true &&
				row.reasoning?.parameterSent?.field === "reasoning_effort" &&
				row.reasoning?.parameterSent?.value === "none",
		),
		true,
	);
	assert.equal(
		completedRequests.every((row) => row.maxTokens?.requested === 2048 && row.maxTokens?.admitted === true),
		true,
	);
	const mergedRequests = result.turns[0]?.requestTelemetry ?? [];
	assert.ok(mergedRequests.length >= 1);
	assert.equal(mergedRequests[0]?.requestOrdinal, 1);
	assert.ok(mergedRequests[0]?.outputLimit.requested === 2048);
	assert.equal(mergedRequests[0]?.reasoning.parameterSent.present, true);
	assert.equal(result.turns[0]?.reasoningProfile?.requested.effort, "off");
	// Protected acceptance and small-write path remain intact with the modular profile.
	assert.equal(result.turns[0]?.requestTelemetry?.every((record) => record.publicTextPresent !== undefined), true);
});
