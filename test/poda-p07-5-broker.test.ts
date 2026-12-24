import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P07_5_BROKER_SCRIPT, podaRealUsageReadingRefusal, startPodaOperationalBroker, type PodaBrokerScriptStep } from "../src/poda/p07-5-operational-broker.js";
import { readPodaUsageReport } from "../src/poda/p07-5-usage-report.js";

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 5000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = fn();
		if (value) return value;
		await sleep(30);
	}
	throw new Error("waitFor timed out");
}

async function fastWaitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 1500): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = fn();
		if (value) return value;
		await sleep(2);
	}
	throw new Error("fastWaitFor timed out");
}

interface TestBroker {
	readonly url: string;
	readonly token: string;
	readonly dir: string;
	readonly child: ChildProcess;
	readonly config: Record<string, unknown>;
	stop(): Promise<void>;
	appendControl(command: Record<string, unknown>): void;
	readAccounting(): Array<Record<string, unknown>>;
	readStatus(): Record<string, unknown> | null;
}

async function startTestBroker(overrides: {
	readonly script?: readonly PodaBrokerScriptStep[];
	readonly budget?: { maxGrossTokens: number; maxNewTokens: number };
	readonly requestLimits?: { maxBytes: number; maxConcurrent: number; maxRequests: number };
	readonly tokenExpiresAtEpochMs?: number;
	readonly deadlineEpochMs?: number;
	readonly expectedModel?: string;
	readonly reasoning?: {
		readonly requestedEffort: string | null;
		readonly endpointAcceptance?: "supported" | "unsupported" | "unknown";
		readonly effectiveEffortObservability?: "observable" | "unknown";
	} | null;
} = {}): Promise<TestBroker> {
	const dir = mkdtempSync(join(tmpdir(), "poda-broker-test-"));
	const stateDir = join(dir, "state");
	const controlDir = join(dir, "control");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(controlDir, { recursive: true });
	writeFileSync(join(controlDir, "commands.jsonl"), "", "utf8");
	const token = "test-capability-token-0123456789";
	const port = 18000 + Math.floor(Math.random() * 1000);
	const config = {
		schemaVersion: 1,
		missionId: "broker-test",
		sessionId: "session-assigned-by-controller",
		executionId: "execution-assigned-by-controller",
		expectedModel: overrides.expectedModel ?? "poda-fake-chat",
		modelMaxTokens: 64,
		port,
		tokenSha256: sha256(token),
		tokenExpiresAtEpochMs: overrides.tokenExpiresAtEpochMs ?? Date.now() + 60_000,
		deadlineEpochMs: overrides.deadlineEpochMs ?? Date.now() + 60_000,
		requestLimits: overrides.requestLimits ?? { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 10 },
		budget: overrides.budget ?? { maxGrossTokens: 10_000, maxNewTokens: 8_000 },
		upstream: {
			mode: "fake_script",
			allowedHost: "api.commandcode.ai",
			providerPath: "/v1/chat/completions",
			egress: "disabled_in_p07_5",
		},
		script: overrides.script ?? [
			{ type: "message", text: "hello from fictitious upstream", usage: { input: 10, cached: 0, output: 4 } },
		],
		simulatedCache: true,
		reasoning: overrides.reasoning ?? null,
	};
	const configPath = join(dir, "broker-config.json");
	writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
	const scriptPath = join(dir, "broker.cjs");
	writeFileSync(scriptPath, P07_5_BROKER_SCRIPT, "utf8");
	const child = spawn(process.execPath, [scriptPath], {
		env: {
			...process.env,
			PODA_BROKER_CONFIG: configPath,
			PODA_BROKER_STATE: stateDir,
			PODA_BROKER_CONTROL: controlDir,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let logs = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		logs += chunk;
	});
	await waitFor(() => logs.includes("PODA_BROKER_READY"));
	return {
		url: `http://127.0.0.1:${port}`,
		token,
		dir,
		child,
		config,
		async stop() {
			child.kill("SIGKILL");
			await new Promise((resolve) => child.once("close", resolve));
		},
		appendControl(command: Record<string, unknown>) {
			writeFileSync(join(controlDir, "commands.jsonl"), `${JSON.stringify(command)}\n`, { flag: "a" });
		},
		readAccounting() {
			const path = join(stateDir, "accounting.jsonl");
			try {
				return readFileSync(path, "utf8")
					.split(/\r?\n/)
					.map((line) => line.trim())
					.filter(Boolean)
					.map((line) => JSON.parse(line) as Record<string, unknown>);
			} catch {
				return [];
			}
		},
		readStatus() {
			const path = join(stateDir, "status.json");
			try {
				return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
			} catch {
				return null;
			}
		},
	};
}

/** Opens a request and sends all but its last bytes, so the broker is left waiting in takeBody. */
function openSlowRequest(broker: TestBroker): { response: Promise<{ status: number; raw: string }>; finish(): void } {
	const body = JSON.stringify({ model: "poda-fake-chat", stream: true, max_completion_tokens: 64, messages: [{ role: "user", content: "test prompt" }] });
	const cut = Math.max(1, body.length - 10);
	const url = new URL(`${broker.url}/provider/v1/chat/completions`);
	let finishRequest!: () => void;
	const response = new Promise<{ status: number; raw: string }>((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: url.hostname,
				port: url.port,
				path: url.pathname,
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${broker.token}`, "content-length": Buffer.byteLength(body) },
			},
			(res) => {
				let raw = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => void (raw += chunk));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, raw }));
			},
		);
		req.on("error", reject);
		req.write(body.slice(0, cut));
		finishRequest = () => req.end(body.slice(cut));
	});
	return { response, finish: () => finishRequest() };
}

function request(
	broker: TestBroker,
	options: {
		readonly token?: string;
		readonly model?: string;
		readonly path?: string;
		readonly method?: string;
		readonly body?: unknown;
		readonly signal?: AbortSignal;
	} = {},
): Promise<Response> {
	return fetch(`${broker.url}${options.path ?? "/provider/v1/chat/completions"}`, {
		method: options.method ?? "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${options.token ?? broker.token}`,
		},
		body: options.method === "GET" ? undefined : JSON.stringify(options.body ?? {
			model: options.model ?? "poda-fake-chat",
			stream: true,
			max_completion_tokens: 64,
			messages: [{ role: "user", content: "test prompt" }],
		}),
		signal: options.signal,
	});
}

test("P07.5 operational broker enforces route, token, identity, size, concurrency and budget controls", async () => {
	const broker = await startTestBroker({ requestLimits: { maxBytes: 8192, maxConcurrent: 1, maxRequests: 10 }, budget: { maxGrossTokens: 1000, maxNewTokens: 1000 } });
	try {
		const wrongRoute = await request(broker, { path: "/wrong" });
		assert.equal(wrongRoute.status, 404);
		const wrongMethod = await request(broker, { method: "GET" });
		assert.equal(wrongMethod.status, 404);
		const wrongToken = await request(broker, { token: "wrong-token" });
		assert.equal(wrongToken.status, 401);
		const wrongModel = await request(broker, { model: "other-model" });
		assert.equal(wrongModel.status, 403);
		const tooLarge = await request(broker, { body: { model: "poda-fake-chat", messages: [{ role: "user", content: "x".repeat(9000) }] } });
		assert.equal(tooLarge.status, 413);
		const overBudget = await request(broker, { body: { model: "poda-fake-chat", max_completion_tokens: 64, messages: [{ role: "user", content: "x".repeat(4000) }] } });
		assert.equal(overBudget.status, 402);

		const first = await request(broker);
		assert.equal(first.status, 200);
		const text = await first.text();
		assert.match(text, /hello from fictitious upstream/);
		assert.match(text, /data: \[DONE\]/);
		let accounting: Array<Record<string, unknown>>;
		try {
			accounting = await waitFor(() => {
				const records = broker.readAccounting();
				return records.some((record) => record.status === "rejected" && record.reason === "request_too_large") &&
					records.some((record) => record.status === "rejected" && record.reason === "budget_exceeded") &&
					records.some((record) => record.status === "completed")
					? records
					: null;
			});
		} catch (err) {
			console.error("accounting debug", JSON.stringify(broker.readAccounting()));
			console.error("status debug", JSON.stringify(broker.readStatus()));
			throw err;
		}
		assert.ok(accounting.some((record) => record.status === "completed"));
		const completed = accounting.find((record) => record.status === "completed") as Record<string, unknown>;
		const observed = completed.observedIdentity as Record<string, unknown>;
		assert.equal(observed.sessionId, "session-assigned-by-controller");
		assert.equal(observed.provider, "poda-fake-upstream");
		const requested = completed.requestedIdentity as Record<string, unknown>;
		assert.equal(requested.model, "poda-fake-chat");
		assert.equal(completed.providerCredentialUsedByBrokerOnly, true);
		assert.equal(completed.realProviderCalls, 0);
		assert.equal(completed.cacheSimulated, true);
		assert.equal(JSON.stringify(completed).includes("test prompt"), false);
	} finally {
		await broker.stop();
	}
});

test("P07.5 operational broker imposes the request output cap from remaining budget", async () => {
	const body = {
		model: "poda-fake-chat",
		stream: true,
		max_completion_tokens: 512,
		messages: [{ role: "user", content: "hello" }],
	};
	const rawBytes = Buffer.byteLength(JSON.stringify(body));
	const ceiling = rawBytes + 64;
	const margin = 128;
	const budget = ceiling + margin + 30;
	const broker = await startTestBroker({
		budget: { maxGrossTokens: budget, maxNewTokens: budget },
		script: [{ type: "message", text: "ok", usage: { input: 10, cached: 0, output: 4 } }],
	});
	try {
		const response = await request(broker, { body });
		assert.equal(response.status, 200);
		await response.text();
		const completed = await waitFor(() => {
			const record = broker.readAccounting().find((entry) => entry.status === "completed");
			return record ?? null;
		});
		const maxTokens = completed.maxTokens as Record<string, unknown>;
		assert.equal(maxTokens.requested, 64);
		assert.equal(maxTokens.clamped, true);
		const effective = Number(maxTokens.effective);
		assert.equal(effective, 30);
		assert.equal(completed.effectiveMaxTokens, effective);
		const admission = completed.inputAdmission as Record<string, unknown>;
		assert.equal(admission.known, true);
		assert.equal(admission.bytes, rawBytes);
		assert.equal(admission.ceiling, ceiling);
		assert.equal(admission.verifiedUpperBound, false);
		assert.match(String(admission.policy), /no_verified_provider_tokenizer_bound/);
	} finally {
		await broker.stop();
	}
});

test("H12 broker admission uses a non-guaranteed precautionary byte ceiling and rejects requests lacking remaining margin", async () => {
	const body = {
		model: "poda-fake-chat",
		stream: true,
		max_completion_tokens: 10,
		messages: [{ role: "user", content: "margen" }],
	};
	const raw = JSON.stringify(body);
	const rawBytes = Buffer.byteLength(raw);
	const ceiling = rawBytes + 64;
	const margin = 128;

	// Exact ceiling+margin leaves zero admissible output -> reject fail-closed.
	const rejectedBroker = await startTestBroker({
		budget: { maxGrossTokens: ceiling + margin, maxNewTokens: ceiling + margin },
		script: [{ type: "message", text: "never", usage: { input: 1, cached: 0, output: 1 } }],
	});
	try {
		const rejected = await request(rejectedBroker, { body });
		assert.equal(rejected.status, 402);
		const record = await waitFor(() => {
			const entry = rejectedBroker.readAccounting().find((row) => row.status === "rejected" && row.reason === "budget_exceeded");
			return entry ?? null;
		});
		const admission = record.inputAdmission as Record<string, unknown>;
		assert.equal(admission.verifiedUpperBound, false);
		assert.equal(admission.ceiling, ceiling);
		assert.equal(Number(record.admissibleOutputGross), 0);
	} finally {
		await rejectedBroker.stop();
	}

	// A small positive margin above ceiling+margin admits exactly the remaining output.
	const admittedBroker = await startTestBroker({
		budget: { maxGrossTokens: ceiling + margin + 5, maxNewTokens: ceiling + margin + 5 },
		script: [{ type: "message", text: "ok", usage: { input: 1, cached: 0, output: 1 } }],
	});
	try {
		const admitted = await request(admittedBroker, { body });
		assert.equal(admitted.status, 200);
		await admitted.text();
		const completed = await waitFor(() => {
			const entry = admittedBroker.readAccounting().find((row) => row.status === "completed");
			return entry ?? null;
		});
		const maxTokens = completed.maxTokens as Record<string, unknown>;
		assert.equal(maxTokens.effective, 5);
		assert.equal(maxTokens.clamped, true);
		const admission = completed.inputAdmission as Record<string, unknown>;
		assert.equal(admission.verifiedUpperBound, false);
		assert.match(String(admission.policy), /not a guaranteed token upper bound/);
	} finally {
		await admittedBroker.stop();
	}

	// Malformed/unknown request shape fails closed before any reservation.
	const malformed = await startTestBroker();
	try {
		const response = await fetch(`${malformed.url}/provider/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${malformed.token}` },
			body: "{not-json",
		});
		assert.equal(response.status, 400);
	} finally {
		await malformed.stop();
	}
});

test("P07.5 operational broker token expiry and revoked capability token are rejected", async () => {
	const expired = await startTestBroker({ tokenExpiresAtEpochMs: Date.now() - 1 });
	try {
		const response = await request(expired);
		assert.equal(response.status, 401);
	} finally {
		await expired.stop();
	}
	const broker = await startTestBroker();
	try {
		broker.appendControl({ cmd: "revoke", reason: "operator_revoked" });
		let status = 0;
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			status = (await request(broker)).status;
			if (status === 401) break;
			await sleep(50);
		}
		assert.equal(status, 401);
		assert.equal(broker.readStatus()?.revoked, true);
	} finally {
		await broker.stop();
	}
});

test("P07.5 operational broker accounts an interrupted stream conservatively and enforces concurrency", async () => {
	const broker = await startTestBroker({
		requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 10 },
		script: [{ type: "message", text: "y".repeat(60_000), usage: { input: 50, cached: 0, output: 1000 } }],
	});
	try {
		const controller = new AbortController();
		const firstResponse = await request(broker, { signal: controller.signal });
		assert.equal(firstResponse.status, 200);
		const firstBody = firstResponse.text().catch(() => "");
		await waitFor(() => (broker.readStatus()?.active as number | undefined) === 1);
		const concurrent = await request(broker);
		assert.equal(concurrent.status, 429);
		broker.appendControl({ cmd: "cancel", reason: "operator_cancel" });
		let cancelled: Record<string, unknown>;
		try {
			cancelled = await waitFor(() =>
				broker.readAccounting().find((record) => record.status === "cancelled"),
			);
		} catch (err) {
			console.error("cancel accounting debug", JSON.stringify(broker.readAccounting()));
			console.error("cancel status debug", JSON.stringify(broker.readStatus()));
			throw err;
		}
		controller.abort();
		await firstBody;
		assert.equal(cancelled.settlement, "conservative_reservation_charge");
		const usage = cancelled.usage as Record<string, unknown>;
		assert.ok((usage.gross as number) > 0);
	} finally {
		await broker.stop();
	}
});

test("P07.5 operational broker real mode refuses to start without an approved activation artifact", async () => {
	const missionDir = mkdtempSync(join(tmpdir(), "poda-broker-real-refuse-"));
	await assert.rejects(
		startPodaOperationalBroker({
			missionId: "real-refuse",
			sessionId: "session",
			executionId: "execution",
			expectedModel: "poda-fake-chat",
			workerToken: "token",
			tokenExpiresAtEpochMs: Date.now() + 60_000,
			deadlineEpochMs: Date.now() + 60_000,
			budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
			requestLimits: { maxBytes: 1024, maxConcurrent: 1, maxRequests: 2 },
			script: [],
			upstreamMode: "real_provider",
			activation: null,
			providerCredential: "broker-only-credential",
			missionDir,
		}),
		/activation artifact is required/,
	);
});

test("real mode refuses counting modes and cache profiles without demonstrated guarantees, before anything starts", async () => {
	const profile = { semantics: "inside_input", provenance: "test", measuredAt: "2026-12-17T00:00:00Z", expiresAt: "2026-12-24T00:00:00Z" } as const;
	for (const [usageReading, reason] of [
		[{ counting: "cumulative" }, /not cumulative counting/],
		[{ counting: "incremental" }, /not incremental counting/],
		[{ cacheProfile: profile }, /a cache profile stays in the lab/],
		[{ counting: "single", cacheProfile: profile }, /a cache profile stays in the lab/],
	] as const) {
		const missionDir = join(mkdtempSync(join(tmpdir(), "poda-broker-real-reading-")), "mission");
		await assert.rejects(
			startPodaOperationalBroker({
				missionId: "real-reading", sessionId: "session", executionId: "execution", expectedModel: "poda-fake-chat",
				workerToken: "token", tokenExpiresAtEpochMs: Date.now() + 60_000, deadlineEpochMs: Date.now() + 60_000,
				budget: { maxGrossTokens: 1000, maxNewTokens: 1000 }, requestLimits: { maxBytes: 1024, maxConcurrent: 1, maxRequests: 2 },
				script: [], upstreamMode: "real_provider", activation: null, providerCredential: "broker-only-credential", missionDir,
				usageReading: usageReading as never,
				docker: (() => { throw new Error("docker must not be reached"); }) as never,
			}),
			reason,
		);
		assert.equal(existsSync(missionDir), false, "nothing was created");
	}
	assert.equal(podaRealUsageReadingRefusal(undefined), null);
	assert.equal(podaRealUsageReadingRefusal({ counting: "single" }), null);
});

test("P07.5 operational broker deadline cancels an in-flight stream", async () => {
	const broker = await startTestBroker({
		deadlineEpochMs: Date.now() + 500,
		script: [{ type: "message", text: "z".repeat(60_000), usage: { input: 50, cached: 0, output: 1000 } }],
	});
	try {
		const response = await request(broker);
		assert.equal(response.status, 200);
		await response.text().catch(() => "");
		const cancelled = await waitFor(() =>
			broker.readAccounting().find((record) => record.status === "cancelled"),
		);
		assert.equal(cancelled.interruptionReason, "deadline");
	} finally {
		await broker.stop();
	}
});

test("P07.5 operational broker records sanitized per-request reasoning parameter, output limit and reasoning usage", async () => {
	const broker = await startTestBroker({
		budget: { maxGrossTokens: 2000, maxNewTokens: 1500 },
		reasoning: { requestedEffort: "off", endpointAcceptance: "unknown", effectiveEffortObservability: "unknown" },
		script: [
			{
				type: "message",
				text: "ok",
				usage: { input: 20, cached: 0, output: 5, reasoning: 2 },
				finishReason: "stop",
			},
		],
	});
	try {
		const explicit = await request(broker, {
			body: {
				model: "poda-fake-chat",
				stream: true,
				max_completion_tokens: 64,
				reasoning_effort: "none",
				messages: [{ role: "user", content: "do not store this prompt body" }],
			},
		});
		assert.equal(explicit.status, 200);
		await explicit.text();
		const completed = await waitFor(() =>
			broker.readAccounting().find((record) => record.status === "completed"),
		);
		const outputRequest = completed.outputLimitRequest as Record<string, unknown>;
		assert.equal(outputRequest.field, "max_completion_tokens");
		assert.equal(outputRequest.value, 64);
		const maxTokens = completed.maxTokens as Record<string, unknown>;
		assert.equal(maxTokens.requested, 64);
		assert.equal(maxTokens.effective, 64);
		assert.equal(maxTokens.admitted, true);
		const reasoning = completed.reasoning as Record<string, unknown>;
		assert.equal(reasoning.requestedEffort, "off");
		assert.equal(reasoning.endpointAcceptance, "unknown");
		const parameterSent = reasoning.parameterSent as Record<string, unknown>;
		assert.equal(parameterSent.present, true);
		assert.equal(parameterSent.field, "reasoning_effort");
		assert.equal(parameterSent.value, "none");
		const effective = reasoning.effectiveEffort as Record<string, unknown>;
		assert.equal(effective.status, "unknown");
		assert.equal(effective.value, null);
		const usage = completed.usage as Record<string, unknown>;
		assert.equal(usage.reasoning, 2);
		assert.equal(JSON.stringify(completed).includes("do not store this prompt body"), false);
	} finally {
		await broker.stop();
	}
});

test("P07.5 operational broker captures absent reasoning parameter without claiming reasoning disabled", async () => {
	const broker = await startTestBroker({
		reasoning: { requestedEffort: "low", endpointAcceptance: "unsupported" },
	});
	try {
		const response = await request(broker, {
			body: {
				model: "poda-fake-chat",
				stream: true,
				max_completion_tokens: 64,
				messages: [{ role: "user", content: "unsupported parameter fixture" }],
			},
		});
		assert.equal(response.status, 200);
		await response.text();
		const completed = await waitFor(() =>
			broker.readAccounting().find((record) => record.status === "completed"),
		);
		const reasoning = completed.reasoning as Record<string, unknown>;
		assert.equal(reasoning.requestedEffort, "low");
		assert.equal(reasoning.endpointAcceptance, "unsupported");
		const parameterSent = reasoning.parameterSent as Record<string, unknown>;
		assert.equal(parameterSent.present, false);
		assert.equal(parameterSent.field, null);
		assert.equal(parameterSent.value, null);
		const effective = reasoning.effectiveEffort as Record<string, unknown>;
		assert.equal(effective.status, "unknown");
	} finally {
		await broker.stop();
	}
});

test("P07.5 operational broker records budget rejection output-limit requested/effective and wire evidence", async () => {
	const body = {
		model: "poda-fake-chat",
		stream: true,
		max_completion_tokens: 64,
		reasoning_effort: "low",
		messages: [{ role: "user", content: "x".repeat(4000) }],
	};
	const broker = await startTestBroker({
		budget: { maxGrossTokens: 100, maxNewTokens: 100 },
		reasoning: { requestedEffort: "low", endpointAcceptance: "unknown" },
	});
	try {
		const response = await request(broker, { body });
		assert.equal(response.status, 402);
		const rejected = await waitFor(() =>
			broker.readAccounting().find((record) => record.status === "rejected" && record.reason === "budget_exceeded"),
		);
		const maxTokens = rejected.maxTokens as Record<string, unknown>;
		assert.equal(maxTokens.requested, 64);
		assert.equal(maxTokens.effective, null);
		assert.equal(maxTokens.admitted, false);
		const reasoning = rejected.reasoning as Record<string, unknown>;
		const parameterSent = reasoning.parameterSent as Record<string, unknown>;
		assert.equal(parameterSent.present, true);
		assert.equal(parameterSent.value, "low");
	} finally {
		await broker.stop();
	}
});

test("P07.5 operational broker re-checks request limits after reading the body so concurrent requests never share a slot", async () => {
	const longMessage = { type: "message" as const, text: "x".repeat(400), usage: { input: 10, cached: 0, output: 4 } };
	const concurrency = await startTestBroker({ requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 10 }, script: [longMessage] });
	try {
		const one = openSlowRequest(concurrency);
		const two = openSlowRequest(concurrency);
		await sleep(30);
		one.finish();
		two.finish();
		const replies = await Promise.all([one.response, two.response]);
		assert.deepEqual(replies.map((reply) => reply.status).sort((a, b) => a - b), [200, 429]);
		const rejected = concurrency.readAccounting().filter((entry) => entry.status === "rejected" && entry.reason === "concurrency_limit");
		assert.equal(rejected.length, 1);
		assert.equal((concurrency.readStatus()?.requests as { rejected: number }).rejected, 1);
	} finally {
		await concurrency.stop();
	}

	const requestLimit = await startTestBroker({ requestLimits: { maxBytes: 262_144, maxConcurrent: 5, maxRequests: 1 }, script: [longMessage] });
	try {
		const one = openSlowRequest(requestLimit);
		const two = openSlowRequest(requestLimit);
		await sleep(30);
		one.finish();
		two.finish();
		const replies = await Promise.all([one.response, two.response]);
		assert.deepEqual(replies.map((reply) => reply.status).sort((a, b) => a - b), [200, 429]);
		const rejected = requestLimit.readAccounting().filter((entry) => entry.status === "rejected" && entry.reason === "request_limit_exceeded");
		assert.equal(rejected.length, 1);
		const requests = requestLimit.readStatus()?.requests as { total: number; rejected: number };
		assert.equal(requests.total, 1);
		assert.equal(requests.rejected, 1);
	} finally {
		await requestLimit.stop();
	}
});

test("P07.5 operational broker re-checks revocation, cancellation, deadline and close after reading the body", async () => {
	const revoked = await startTestBroker();
	try {
		const slow = openSlowRequest(revoked);
		await sleep(30);
		revoked.appendControl({ cmd: "revoke" });
		await fastWaitFor(() => revoked.readStatus()?.revoked === true);
		slow.finish();
		const reply = await slow.response;
		assert.equal(reply.status, 401);
		assert.match(reply.raw, /capability token revoked/);
		assert.equal(revoked.readAccounting().filter((entry) => entry.status === "rejected" && entry.reason === "capability_token_revoked").length, 1);
		assert.equal((revoked.readStatus()?.requests as { rejected: number }).rejected, 1);
	} finally {
		await revoked.stop();
	}

	const cancelled = await startTestBroker();
	try {
		const slow = openSlowRequest(cancelled);
		await sleep(30);
		cancelled.appendControl({ cmd: "cancel", reason: "controller_cancel" });
		await fastWaitFor(() => cancelled.readStatus()?.cancelled === true);
		slow.finish();
		const reply = await slow.response;
		assert.equal(reply.status, 409);
		assert.match(reply.raw, /controller_cancel/);
		assert.equal(cancelled.readAccounting().filter((entry) => entry.status === "rejected" && entry.reason === "mission_cancelled").length, 1);
		assert.equal((cancelled.readStatus()?.requests as { rejected: number }).rejected, 1);
	} finally {
		await cancelled.stop();
	}

	const expired = await startTestBroker({ deadlineEpochMs: Date.now() + 1500 });
	try {
		const slow = openSlowRequest(expired);
		await sleep(1600);
		slow.finish();
		const reply = await slow.response;
		assert.equal(reply.status, 408);
		assert.match(reply.raw, /mission deadline exceeded/);
		assert.equal(expired.readAccounting().filter((entry) => entry.status === "rejected" && entry.reason === "deadline_exceeded").length, 1);
		assert.equal((expired.readStatus()?.requests as { rejected: number }).rejected, 1);
	} finally {
		await expired.stop();
	}

	const closing = await startTestBroker();
	let closed = false;
	try {
		const exited = new Promise<void>((resolve) => closing.child.once("close", () => resolve()));
		const slow = openSlowRequest(closing);
		await sleep(30);
		closing.appendControl({ cmd: "close" });
		await fastWaitFor(() => closing.readStatus()?.closeRequested === true);
		slow.finish();
		// The broker leaves 120 ms after it is told to: on a loaded machine the rest of the body finds the connection already cut.
		const reply = await slow.response.catch((error: NodeJS.ErrnoException) => error);
		if (reply instanceof Error) assert.match(String(reply.code), /^(?:ECONNRESET|EPIPE|ECONNREFUSED)$/);
		else {
			assert.equal(reply.status, 503);
			assert.match(reply.raw, /broker close requested/);
			assert.equal(closing.readAccounting().filter((entry) => entry.status === "rejected" && entry.reason === "broker_closing").length, 1);
		}
		assert.equal(closing.readAccounting().some((entry) => entry.status !== "rejected"), false, "it is never admitted");
		await exited;
		closed = true;
	} finally {
		if (!closed && closing.child.exitCode === null && closing.child.signalCode === null) await closing.stop();
	}
});

test("P07.5 operational broker: a client that leaves is never admitted half read, and gives back its slot when it leaves in the middle", async () => {
	const broker = await startTestBroker({
		requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 10 },
		script: [{ type: "message", text: "x".repeat(4_000), usage: { input: 10, cached: 0, output: 4 } }],
	});
	try {
		// A whole JSON, but fewer bytes than it said: the client goes before the rest.
		const body = JSON.stringify({ model: "poda-fake-chat", stream: true, max_completion_tokens: 64, messages: [{ role: "user", content: "test prompt" }] });
		const url = new URL(`${broker.url}/provider/v1/chat/completions`);
		const cut = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${broker.token}`, "content-length": Buffer.byteLength(body) + 50 } });
		cut.on("error", () => {});
		cut.write(body);
		await sleep(150);
		cut.destroy();
		await waitFor(() => broker.readAccounting().some((entry) => entry.status === "rejected" && entry.reason === "client_closed"));
		assert.equal(broker.readAccounting().some((entry) => entry.status !== "rejected"), false, "nothing was admitted nor reserved");

		const leaving = new AbortController();
		const started = await request(broker, { signal: leaving.signal });
		assert.equal(started.status, 200);
		leaving.abort();
		await started.text().catch(() => "");
		const left = await waitFor(() => broker.readAccounting().find((entry) => entry.interruptionReason === "client_close"));
		assert.equal(left.status, "cancelled");
		assert.equal(left.settlement, "conservative_reservation_charge");
		const next = await request(broker);
		assert.equal(next.status, 200, "the only slot is free again");
		await next.text();
	} finally {
		await broker.stop();
	}
});

test("a usage report without its input or its output is not an observed one, so its reservation is charged whole", () => {
	// The broker runs this same function: its source is copied into the script.
	assert.ok(P07_5_BROKER_SCRIPT.includes(String(readPodaUsageReport)));
	const options = { counting: "single", cachePolicy: "conservative", bodyBytes: 4_000, maxBytesPerToken: 5, streamEnded: true, truncated: false } as const;
	const observed = (usage: unknown) => readPodaUsageReport(`data: ${JSON.stringify({ model: "m", usage })}\n\ndata: [DONE]\n`, options).usable;
	assert.equal(observed({ prompt_tokens: 900, completion_tokens: 10, total_tokens: 910 }), true);
	assert.equal(observed({ prompt_tokens: 900, completion_tokens: 0 }), true);
	assert.equal(observed({ completion_tokens: 120, total_tokens: 120 }), false);
	assert.equal(observed({ prompt_tokens: 900 }), false);
	assert.equal(observed({ total_tokens: 910 }), false);
	assert.equal(observed({ prompt_tokens_details: { cached_tokens: 800 } }), false);
	assert.equal(observed(null), false);
});
