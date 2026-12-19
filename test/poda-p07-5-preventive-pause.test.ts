import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createEmptyPodaCausalRecoveryLedger,
	recordPodaCausalAttempt,
} from "../src/poda/p07-5-causal-recovery-ledger.js";
import {
	P07_5_BROKER_SCRIPT,
	settlePodaBroker,
	type PodaBrokerAccountingRecord,
	type PodaBrokerScriptStep,
	type PodaBrokerStatus,
} from "../src/poda/p07-5-operational-broker.js";
import {
	buildPodaPreventivePolicies,
	classifyPodaBrokerOutcome,
	decidePodaPauseRecovery,
	resolvePodaPreventivePolicy,
	toPodaBrokerPreventiveConfig,
	validatePodaPreventivePauseSpec,
	type PodaBrokerPreventivePauseConfig,
	type PodaPauseRecoveryInput,
	type PodaPreventivePauseSpec,
} from "../src/poda/p07-5-preventive-pause.js";
import {
	mergePodaTurnRequestTelemetry,
	summarizePodaRequestTerminations,
} from "../src/poda/p07-5-request-telemetry.js";

import { PODA_OBSERVER_PREVENTIVE_PAUSE } from "../src/poda/p07-5-first-mission.js";

const TOKEN = "test-capability-token-0123456789";

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

async function until<T>(fn: () => T | null | undefined | false, timeoutMs = 8000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = fn();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("condition not met in time");
}

async function startBroker(options: {
	readonly preventivePause?: PodaBrokerPreventivePauseConfig | null;
	readonly budget?: { readonly maxGrossTokens: number; readonly maxNewTokens: number };
	readonly maxRequests?: number;
	readonly script?: readonly PodaBrokerScriptStep[];
}) {
	const dir = mkdtempSync(join(tmpdir(), "poda-preventive-pause-"));
	const state = join(dir, "state");
	const control = join(dir, "control");
	mkdirSync(state);
	mkdirSync(control);
	writeFileSync(join(control, "commands.jsonl"), "");
	const port = await freePort();
	const configPath = join(dir, "config.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			schemaVersion: 1,
			missionId: "pause-test",
			sessionId: "s",
			executionId: "e",
			expectedModel: "poda-fake-chat",
			modelMaxTokens: 8192,
			port,
			tokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
			tokenExpiresAtEpochMs: Date.now() + 120_000,
			deadlineEpochMs: Date.now() + 120_000,
			requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: options.maxRequests ?? 20 },
			budget: options.budget ?? { maxGrossTokens: 400_000, maxNewTokens: 80_000 },
			upstream: { mode: "fake_script" },
			script: options.script ?? [
				{ type: "message", text: "first", usage: { input: 1000, cached: 0, output: 10 } },
				{ type: "message", text: "second", usage: { input: 1000, cached: 0, output: 10 } },
			],
			preventivePause: options.preventivePause ?? null,
		}),
	);
	writeFileSync(join(dir, "broker.cjs"), P07_5_BROKER_SCRIPT);
	const child = spawn(process.execPath, [join(dir, "broker.cjs")], {
		env: { ...process.env, PODA_BROKER_CONFIG: configPath, PODA_BROKER_STATE: state, PODA_BROKER_CONTROL: control },
		stdio: ["ignore", "pipe", "inherit"],
	});
	const exited = new Promise((resolve) => child.once("close", resolve));
	let log = "";
	child.stdout.on("data", (chunk) => {
		log += String(chunk);
	});
	await until(() => log.includes("PODA_BROKER_READY"));
	const readStatus = (): PodaBrokerStatus | null => {
		try {
			return JSON.parse(readFileSync(join(state, "status.json"), "utf8")) as PodaBrokerStatus;
		} catch {
			return null;
		}
	};
	const command = (value: Record<string, unknown>): void =>
		appendFileSync(join(control, "commands.jsonl"), `${JSON.stringify(value)}\n`);
	return {
		exited,
		readStatus,
		command,
		/** Makes every status write fail until the returned function runs. */
		blockStatus(): () => void {
			const blocker = join(state, "status.json.tmp");
			mkdirSync(blocker);
			return () => rmdirSync(blocker);
		},
		rawCommand: (text: string): void => appendFileSync(join(control, "commands.jsonl"), text),
		async release(policyId: string, epoch: number) {
			command({ cmd: "preventive_release", policyId, epoch });
			return until(() => {
				const pause = readStatus()?.preventivePause;
				return pause?.epoch === epoch && pause.activePolicyId === policyId ? pause : null;
			});
		},
		records(): PodaBrokerAccountingRecord[] {
			return readFileSync(join(state, "accounting.jsonl"), "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as PodaBrokerAccountingRecord);
		},
		async send(contentBytes: number, options: { maxTokens?: number; token?: string; model?: string } = {}) {
			const response = await fetch(`http://127.0.0.1:${port}/provider/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${options.token ?? TOKEN}` },
				body: JSON.stringify({
					model: options.model ?? "poda-fake-chat",
					stream: true,
					max_completion_tokens: options.maxTokens ?? 8192,
					messages: [{ role: "user", content: "x".repeat(contentBytes) }],
				}),
			});
			return { status: response.status, text: await response.text() };
		},
		async stop() {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

function brokerConfig(
	policies: PodaBrokerPreventivePauseConfig["policies"],
): PodaBrokerPreventivePauseConfig {
	return { schemaVersion: 1, profileId: "test", policies };
}

test("broker pauses an oversized request before sending it and counts no generative consumption", async () => {
	const broker = await startBroker({
		preventivePause: brokerConfig({ big: { bodyWatermarkBytes: 4096, minimumUsefulOutputTokens: 512 } }),
	});
	try {
		await broker.release("big", 1);
		assert.equal((await broker.send(100)).status, 200);
		const paused = await broker.send(6000);
		assert.equal(paused.status, 422);
		assert.match(paused.text, /poda_preventive_pause/);
		const record = broker.records().at(-1)!;
		assert.equal(record.status, "paused");
		assert.equal(record.reason, "preventive_pause");
		assert.deepEqual(record.preventivePause?.triggers, ["body_watermark"]);
		assert.equal(record.preventivePause?.policyId, "big");
		assert.equal(record.preventivePause?.bodyWatermarkBytes, 4096);
		assert.equal(record.preventivePause?.budgetAdmissible, true);
		assert.ok((record.bodyBytes ?? 0) > 6000);
		assert.equal(record.realProviderCalls, 0);
		assert.equal(record.requestSent, false);
		assert.equal(record.usage, undefined);
		const status = broker.readStatus()!;
		assert.equal(status.budget?.settledGross, 1010);
		assert.equal(status.budget?.settledNewTokens, 1010);
		assert.equal(status.budget?.reservedNewTokens, 0);
		assert.deepEqual(status.requests, { total: 1, completed: 1, cancelled: 0, rejected: 0, paused: 1 });

		// The pause did not consume a scripted upstream step.
		await broker.release("big", 2);
		assert.match((await broker.send(100)).text, /second/);
	} finally {
		await broker.stop();
	}
});

test("broker stays paused until the controller releases the next epoch", async () => {
	const broker = await startBroker({
		preventivePause: brokerConfig({ big: { bodyWatermarkBytes: 4096, minimumUsefulOutputTokens: null } }),
	});
	try {
		const beforeRelease = await broker.send(10);
		assert.equal(beforeRelease.status, 422);
		assert.deepEqual(broker.records().at(-1)?.preventivePause?.triggers, ["control_not_released"]);
		await broker.release("big", 1);
		assert.equal((await broker.send(6000)).status, 422);
		const small = await broker.send(10);
		assert.equal(small.status, 422);
		assert.deepEqual(broker.records().at(-1)?.preventivePause?.triggers, ["control_not_released"]);

		// Replayed epochs and unknown policies never release control.
		broker.command({ cmd: "preventive_release", policyId: "big", epoch: 1 });
		broker.command({ cmd: "preventive_release", policyId: "missing", epoch: 2 });
		await until(() => broker.readStatus()?.preventivePause?.lastControlError === "unknown_policy");
		assert.equal((await broker.send(10)).status, 422);
		assert.equal(broker.readStatus()?.preventivePause?.epoch, 1);
		await broker.release("big", 2);
		assert.equal((await broker.send(10)).status, 200);
	} finally {
		await broker.stop();
	}
});

test("broker loses no command when its status cannot be written or a command arrives in two parts", async () => {
	const broker = await startBroker({
		preventivePause: brokerConfig({ big: { bodyWatermarkBytes: 4096, minimumUsefulOutputTokens: null } }),
	});
	const wait = () => new Promise((resolve) => setTimeout(resolve, 250));
	const release = (epoch: number) => `${JSON.stringify({ cmd: "preventive_release", policyId: "big", epoch })}\n`;
	try {
		const unblock = broker.blockStatus();
		broker.rawCommand(release(1) + release(2));
		await wait();
		unblock();
		await until(() => broker.readStatus()?.preventivePause?.epoch === 2, 3000);
		broker.rawCommand(release(3).slice(0, 20));
		await wait();
		broker.rawCommand(release(3).slice(20));
		await until(() => broker.readStatus()?.preventivePause?.epoch === 3, 3000);
		assert.equal((await broker.send(10)).status, 200);
	} finally {
		await broker.stop();
	}
});

test("the controller accepts only a broker status written after it asked for one", async () => {
	const broker = await startBroker({});
	const settle = (timeoutMs: number) =>
		settlePodaBroker({ send: broker.command, readStatus: broker.readStatus, timeoutMs });
	try {
		assert.equal((await settle(3000))?.budget?.settledGross, 0);
		const unblock = broker.blockStatus();
		assert.equal((await broker.send(100)).status, 200);
		// The file still says that nothing was spent: that is not an answer.
		assert.equal(broker.readStatus()?.budget?.settledGross, 0);
		assert.equal(await settle(400), null);
		unblock();
		const settled = await settle(3000);
		assert.equal(settled?.budget?.settledGross, 1010);
		assert.ok((settled?.statusWriteFailures ?? 0) > 0);
	} finally {
		await broker.stop();
	}
});

test("broker writes its last status before it exits and a malformed command does not drop the next one", async () => {
	const broker = await startBroker({});
	try {
		broker.rawCommand(`null\n7\n${JSON.stringify({ cmd: "revoke" })}\n`);
		await until(() => broker.readStatus()?.revoked === true, 3000);
		const unblock = broker.blockStatus();
		broker.command({ cmd: "close" });
		setTimeout(unblock, 105);
		await broker.exited;
		assert.equal(broker.readStatus()?.closeRequested, true);
	} finally {
		await broker.stop();
	}
});

test("broker pauses before clamping the output below the useful minimum, relative to what was requested", async () => {
	const budget = { maxGrossTokens: 3000, maxNewTokens: 3000 };
	const policies = brokerConfig({ floor: { bodyWatermarkBytes: null, minimumUsefulOutputTokens: 4096 } });
	const broker = await startBroker({ preventivePause: policies, budget });
	try {
		await broker.release("floor", 1);
		// A small task that asks for little output is not paused by a larger floor.
		assert.equal((await broker.send(10, { maxTokens: 200 })).status, 200);
		const paused = await broker.send(10, { maxTokens: 8192 });
		assert.equal(paused.status, 422);
		const record = broker.records().at(-1)!;
		assert.deepEqual(record.preventivePause?.triggers, ["output_floor"]);
		assert.ok((record.admissibleOutputNew as number) >= 1);
	} finally {
		await broker.stop();
	}
});

test("budget rejection, security violation and provider error keep their own class with a policy active", async () => {
	const broker = await startBroker({
		preventivePause: brokerConfig({ any: { bodyWatermarkBytes: 100_000, minimumUsefulOutputTokens: 64 } }),
		budget: { maxGrossTokens: 1500, maxNewTokens: 1500 },
		script: [{ type: "error", statusCode: 503 }],
	});
	try {
		await broker.release("any", 1);
		assert.equal((await broker.send(10, { token: "wrong" })).status, 401);
		assert.equal((await broker.send(10, { model: "other" })).status, 403);
		assert.equal((await broker.send(4000)).status, 402);
		assert.equal((await broker.send(10)).status, 503);
		assert.deepEqual(broker.records().map(classifyPodaBrokerOutcome), [
			"security_violation",
			"security_violation",
			"budget_rejection",
			"provider_error",
		]);
		assert.equal(classifyPodaBrokerOutcome({ status: "completed" }), "admitted_request");
		assert.equal(classifyPodaBrokerOutcome({ status: "paused", reason: "preventive_pause" }), "preventive_pause");
	} finally {
		await broker.stop();
	}
});

test("a request over the budget pauses only when a watermark-sized request would still fit, and the pause says so", async () => {
	const policies = brokerConfig({ big: { bodyWatermarkBytes: 2000, minimumUsefulOutputTokens: 512 } });
	const recoverable = await startBroker({ preventivePause: policies, budget: { maxGrossTokens: 5000, maxNewTokens: 5000 } });
	try {
		await recoverable.release("big", 1);
		assert.equal((await recoverable.send(6000)).status, 422);
		const record = recoverable.records().at(-1)!;
		assert.equal(record.preventivePause?.budgetAdmissible, false);
	} finally {
		await recoverable.stop();
	}
	const exhausted = await startBroker({ preventivePause: policies, budget: { maxGrossTokens: 2500, maxNewTokens: 2500 } });
	try {
		await exhausted.release("big", 1);
		assert.equal((await exhausted.send(6000)).status, 402);
		assert.equal(exhausted.records().at(-1)?.reason, "budget_exceeded");
	} finally {
		await exhausted.stop();
	}
});

test("a closing request over the budget pauses when a fresh session of the unit would fit, and is rejected when it would not", async () => {
	const sizes = { bodyWatermarkBytes: 5500, minimumUsefulOutputTokens: 512 };
	const status = async (freshSessionBodyBytes: number | null): Promise<[number, string | undefined]> => {
		const broker = await startBroker({
			preventivePause: brokerConfig({ unit: { ...sizes, freshSessionBodyBytes } }),
			budget: { maxGrossTokens: 5000, maxNewTokens: 5000 },
		});
		try {
			await broker.release("unit", 1);
			const response = await broker.send(6000);
			return [response.status, broker.records().at(-1)?.reason ?? undefined];
		} finally {
			await broker.stop();
		}
	};
	assert.deepEqual(await status(2000), [422, "preventive_pause"]);
	assert.deepEqual(await status(null), [402, "budget_exceeded"]);
	assert.deepEqual(await status(4900), [402, "budget_exceeded"]);
});

test("a request over the budget pauses when the session that sent it started small enough, as in observer step 04", async () => {
	const broker = await startBroker({
		// The estimate made before the mission (4,900 B) does not fit; the request that opened the turn did.
		preventivePause: brokerConfig({ unit: { bodyWatermarkBytes: 5500, minimumUsefulOutputTokens: 512, freshSessionBodyBytes: 4900 } }),
		budget: { maxGrossTokens: 5000, maxNewTokens: 5000 },
	});
	try {
		await broker.release("unit", 1);
		assert.equal((await broker.send(1500)).status, 200);
		assert.equal((await broker.send(6000)).status, 422);
		assert.equal(broker.records().at(-1)?.reason, "preventive_pause");
		// The next turn has not opened any session yet, so the measured size of the last one does not count.
		await broker.release("unit", 2);
		assert.equal((await broker.send(6000)).status, 402);
	} finally {
		await broker.stop();
	}
});

test("pauses count against the mission request limit and a broker without a policy keeps its previous behaviour", async () => {
	const limited = await startBroker({
		maxRequests: 2,
		preventivePause: brokerConfig({ big: { bodyWatermarkBytes: 500, minimumUsefulOutputTokens: null } }),
	});
	try {
		await limited.release("big", 1);
		assert.equal((await limited.send(1000)).status, 422);
		assert.equal((await limited.send(1000)).status, 422);
		assert.equal((await limited.send(10)).status, 429);
	} finally {
		await limited.stop();
	}
	const plain = await startBroker({});
	try {
		assert.equal((await plain.send(40_000)).status, 200);
		assert.equal(plain.readStatus()?.preventivePause, null);
	} finally {
		await plain.stop();
	}
});

const SPEC: PodaPreventivePauseSpec = {
	enabled: true,
	profileId: "observer",
	mission: {
		bodyWatermarkBytes: 32_768,
		minimumUsefulOutputTokens: 4096,
		provenance: "R6 replay",
		justification: "initial observer profile",
	},
	byModel: {
		"model-a": { bodyWatermarkBytes: 24_000, provenance: "model", justification: "smaller window" },
	},
	byTask: {
		small_edit: { minimumUsefulOutputTokens: 512, provenance: "task", justification: "short file" },
	},
	byWorkUnit: {
		index: { minimumUsefulOutputTokens: 256, provenance: "unit", justification: "four exports" },
	},
	limits: { maxPausesPerWorkUnit: 2, maxPausesPerMission: 3, maxFreshSessionsPerMission: 3 },
};

test("thresholds resolve field by field from unit, task, model and mission with their provenance", () => {
	const resolve = (model: string, workUnitId: string | null, taskProfile: string | null) =>
		resolvePodaPreventivePolicy({ spec: SPEC, policyId: "p", model, workUnitId, taskProfile });
	const plain = resolve("model-b", "view", null);
	assert.deepEqual([plain.bodyWatermarkBytes.value, plain.bodyWatermarkBytes.scope], [32_768, "mission"]);
	assert.equal(plain.minimumUsefulOutputTokens.value, 4096);
	const byTask = resolve("model-a", "view", "small_edit");
	assert.deepEqual([byTask.bodyWatermarkBytes.value, byTask.bodyWatermarkBytes.scope], [24_000, "model"]);
	assert.deepEqual([byTask.minimumUsefulOutputTokens.value, byTask.minimumUsefulOutputTokens.scope], [512, "task"]);
	const byUnit = resolve("model-a", "index", "small_edit");
	assert.deepEqual([byUnit.minimumUsefulOutputTokens.value, byUnit.minimumUsefulOutputTokens.scope], [256, "work_unit"]);
	assert.equal(byUnit.minimumUsefulOutputTokens.justification, "four exports");

	const policies = buildPodaPreventivePolicies({
		spec: SPEC,
		model: "model-b",
		units: [{ workUnitId: "view" }, { workUnitId: "index", taskProfile: "small_edit" }],
	});
	assert.deepEqual(toPodaBrokerPreventiveConfig(SPEC, policies).policies, {
		"unit-1": { bodyWatermarkBytes: 32_768, minimumUsefulOutputTokens: 4096 },
		"unit-2": { bodyWatermarkBytes: 32_768, minimumUsefulOutputTokens: 256 },
		corrective: { bodyWatermarkBytes: 32_768, minimumUsefulOutputTokens: 4096 },
	});
});

test("a threshold without provenance, justification or a valid value is refused", () => {
	assert.deepEqual(validatePodaPreventivePauseSpec(SPEC), []);
	const reasons = validatePodaPreventivePauseSpec({
		...SPEC,
		mission: { bodyWatermarkBytes: 0, provenance: "", justification: " " },
		limits: { ...SPEC.limits, maxPausesPerMission: -1 },
	});
	assert.equal(reasons.length, 4, reasons.join("; "));
});

const RECOVERY: PodaPauseRecoveryInput = {
	limits: SPEC.limits,
	pausesForWorkUnit: 1,
	pausesForMission: 1,
	consecutivePausesWithoutProgress: 0,
	reconciliation: {
		brokerSettled: true,
		activeRequests: 0,
		reservedGrossTokens: 0,
		reservedNewTokens: 0,
		unresolvedToolCalls: 0,
	},
	workUnitSatisfied: false,
	remainingWorkUnits: 1,
	admittedRequestsInAttempt: 4,
	attemptUsedFreshSession: true,
	nextDispatchBudgetReasons: [],
};

test("pause recovery never loops and only stops for a named reason", () => {
	const decide = (change: Partial<PodaPauseRecoveryInput>) => decidePodaPauseRecovery({ ...RECOVERY, ...change });
	assert.equal(decide({}).action, "retry_work_unit");
	assert.equal(decide({}).functionalFailure, false);
	assert.equal(decide({ workUnitSatisfied: true }).action, "advance_work_unit");
	assert.equal(decide({ workUnitSatisfied: null }).action, "retry_work_unit");
	const stops: readonly [Partial<PodaPauseRecoveryInput>, string][] = [
		[{ reconciliation: { ...RECOVERY.reconciliation, activeRequests: 1 } }, "preventive_pause_unreconciled"],
		[{ reconciliation: { ...RECOVERY.reconciliation, unresolvedToolCalls: 1 } }, "preventive_pause_unreconciled"],
		[{ pausesForWorkUnit: 3 }, "preventive_pause_limit_reached"],
		[{ pausesForMission: 4, workUnitSatisfied: true }, "preventive_pause_limit_reached"],
		[{ admittedRequestsInAttempt: 0 }, "preventive_pause_no_viable_alternative"],
		[{ consecutivePausesWithoutProgress: 2 }, "preventive_pause_no_progress"],
		[{ nextDispatchBudgetReasons: ["block.maxTurns reached (8/8)"] }, "preventive_pause_requires_new_authorization"],
		// An error that stops the mission on its own still stops it when a pause comes after.
		[{ attemptErrorStop: "budget_admission_rejected", workUnitSatisfied: true }, "budget_admission_rejected"],
		[{ attemptErrorStop: "truncated_tool_call" }, "truncated_tool_call"],
		[{ attemptErrorStop: "generation_limit_exhausted" }, "generation_limit_exhausted"],
	];
	for (const [change, stopReason] of stops) {
		const decision = decide(change);
		assert.equal(decision.action, "stop", stopReason);
		assert.equal(decision.stopReason, stopReason);
	}
	// A retained session paused on its first request still has the fresh session as an alternative.
	const retained = decide({ admittedRequestsInAttempt: 0, attemptUsedFreshSession: false });
	assert.equal(retained.action, "retry_work_unit");
	assert.equal(retained.forceFreshSession, true);
	// The last unit being satisfied needs no further dispatch, so spent turns do not turn it into a stop.
	assert.equal(
		decide({ workUnitSatisfied: true, remainingWorkUnits: 0, nextDispatchBudgetReasons: ["x"] }).action,
		"advance_work_unit",
	);
});

test("telemetry reports a pause as its own termination and not as an error or unobserved consumption", () => {
	const [record] = mergePodaTurnRequestTelemetry({
		piObservations: [
			{
				schemaVersion: 1,
				requestOrdinal: 1,
				responseId: null,
				stopReason: "error",
				rawStopReason: null,
				finishReason: null,
				errorPresent: true,
				errorHttpStatus: 422,
				publicTextPresent: false,
				publicTextBytes: 0,
				thinkingBlockPresent: false,
				usage: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 },
				toolCalls: { emitted: 0, complete: 0, truncated: 0, executed: 0, rejected: 0 },
				observedThinkingLevel: null,
				observedProviderThinkingLevel: null,
			},
		],
		brokerRecords: [
			{ requestId: "brk-1", status: "paused", reason: "preventive_pause", httpStatus: 422, bodyBytes: 34_179, realProviderCalls: 0 },
		],
		requestedEffort: null,
		configuredMaxOutputTokensPerRequest: 8192,
	});
	assert.equal(record!.termination, "preventive_pause");
	assert.equal(record!.outcomeClass, "preventive_pause");
	assert.equal(record!.budgetAdmissionRejected, false);
	assert.equal(record!.admission.decision, "paused");
	assert.equal(record!.outputLimit.admitted, false);
	assert.equal(record!.outcome.transportClose.cause, "preventive_pause");
	assert.equal(record!.usage.gross, null);
	assert.equal(record!.usage.observedProviderUsage, null);
	const summary = summarizePodaRequestTerminations([record!]);
	assert.equal(summary.preventivelyPaused, true);
	assert.equal(summary.latestErrorTermination, null);
	assert.equal(summary.budgetAdmissionRejected, false);
});

test("the causal ledger keeps the earlier error and records the pause without turning it into an error", () => {
	const [truncated, paused] = mergePodaTurnRequestTelemetry({
		piObservations: [],
		brokerRecords: [
			{ requestId: "brk-1", status: "failed", reason: "provider_status_503" },
			{ requestId: "brk-2", status: "paused", reason: "preventive_pause" },
		],
		requestedEffort: null,
		configuredMaxOutputTokensPerRequest: 8192,
	});
	const ledger = recordPodaCausalAttempt(createEmptyPodaCausalRecoveryLedger(), {
		attempt: 1,
		workUnitId: "unit",
		criterionRef: null,
		promptSha256: "a".repeat(64),
		requestTelemetry: [truncated!, paused!],
		assessment: {
			processSuccess: true,
			functionalSuccess: false,
			verifiableProgress: false,
			effectiveContentChange: false,
			defectsChanged: false,
			defectsReduced: false,
			defectSignatureSha256: "b".repeat(64),
			workspaceStateSha256: null,
			generationLimitExhausted: false,
			truncatedToolCallDetected: false,
			budgetAdmissionRejected: false,
			terminationClasses: [],
			stagnationStreak: 1,
			stopReason: null,
		},
		verification: null,
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: null,
		at: "2026-12-16T00:00:00.000Z",
	});
	assert.deepEqual(ledger.errors.map((entry) => [entry.kind, entry.status]), [["provider_error", "pending"]]);
	assert.deepEqual(
		ledger.events.filter((event) => event.type === "preventive_pause_observed").map((event) => (event.payload as { requestOrdinal: number }).requestOrdinal),
		[2],
	);
});

// [body bytes, input, cached, output] of every request R6 made, from its preserved accounting.
const R6_REQUESTS = [
	[5875, 1517, 0, 78], [7804, 2023, 1408, 77], [13709, 3422, 1920, 77], [14135, 3533, 3328, 78],
	[18798, 4670, 3456, 95], [20823, 5193, 4608, 78], [27897, 6961, 5120, 378], [29452, 7368, 6912, 321],
	[30942, 7730, 7296, 77], [32608, 8163, 7680, 427], [34179, 8619, 8064, 77], [39930, 9982, 8576, 78],
	[48101, 11811, 9856, 125], [48740, 11965, 11776, 179], [49564, 12173, 0, 76], [52349, 12784, 11904, 108],
	[52737, 0, 0, 0],
] as const;

test("the recorded R6 requests end in a clamp and a rejection, and the observer thresholds return control before both", async () => {
	const script = R6_REQUESTS.map(([, input, cached, output]): PodaBrokerScriptStep => ({
		type: "message",
		text: "r6",
		usage: { input, cached, output },
	}));
	const replay = async (preventivePause: PodaBrokerPreventivePauseConfig | null) => {
		const broker = await startBroker({ script, maxRequests: 32, preventivePause });
		const wrapper = Buffer.byteLength(
			JSON.stringify({ model: "poda-fake-chat", stream: true, max_completion_tokens: 8192, messages: [{ role: "user", content: "" }] }),
		);
		try {
			if (preventivePause) await broker.release("unit-1", 1);
			for (const [bytes] of R6_REQUESTS) {
				if ((await broker.send(bytes - wrapper)).status !== 200) break;
			}
			return { records: broker.records(), status: broker.readStatus()! };
		} finally {
			await broker.stop();
		}
	};

	const before = await replay(null);
	assert.deepEqual(before.records.map((record) => record.bodyBytes), R6_REQUESTS.map(([bytes]) => bytes));
	assert.equal(before.records[15]!.maxTokens?.effective, 108);
	assert.equal(classifyPodaBrokerOutcome(before.records[16]!), "budget_rejection");
	assert.deepEqual([before.status.budget?.settledGross, before.status.budget?.settledNewTokens], [120_243, 28_339]);

	const spec = PODA_OBSERVER_PREVENTIVE_PAUSE;
	const policies = buildPodaPreventivePolicies({
		spec,
		model: "deepseek/deepseek-v4.1-flash",
		units: [{ workUnitId: "observer-helpers", taskProfile: "small-file" }],
	});
	const after = await replay(toPodaBrokerPreventiveConfig(spec, policies));
	assert.equal(after.records.length, 11);
	const pause = after.records.at(-1)!;
	assert.equal(classifyPodaBrokerOutcome(pause), "preventive_pause");
	assert.deepEqual(pause.preventivePause?.triggers, ["body_watermark"]);
	assert.equal(pause.preventivePause?.budgetAdmissible, true);
	assert.ok(after.records.slice(0, 10).every((record) => record.maxTokens?.effective === 8192));
	assert.equal(after.status.budget?.settledNewTokens, 10_538);
});
