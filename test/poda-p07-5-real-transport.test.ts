import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LAB_LABEL, runDocker } from "../src/lab.js";
import { resolveP07ImmutableLocalImage } from "../src/poda/p07-docker-isolation.js";
import { PodaDockerPiExecutor } from "../src/poda/p07-5-docker-pi-executor.js";
import {
	startPodaOperationalBroker,
	type PodaBrokerAccountingRecord,
	type PodaOperationalBroker,
} from "../src/poda/p07-5-operational-broker.js";
import { podaProviderSampleFromBrokerRecord } from "../src/poda/survival/broker-samples.js";
import { podaDockerProbe } from "./poda-docker-probe.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor<T>(
	fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
	timeoutMs = 10_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await fn();
		if (value) return value;
		await sleep(50);
	}
	throw new Error("waitFor timed out");
}

const fixtureDir = resolve(process.cwd(), "test", "fixtures", "poda-transport");
const fixtureMount = fixtureDir.replace(/\\/g, "/");
const fakeCredential = "FAKE_CC_TRANSPORT_CREDENTIAL_5c1d9a";
const activation = {
	schemaVersion: 1,
	authorizationSource: "approved_activation_artifact",
	runId: "run-real-transport-offline",
	operatorId: "operator",
	authorizationReference: "PODA-REAL-TRANSPORT-OFFLINE",
	missionContractSha256: "a".repeat(64),
	approvedRevisionSha: "b".repeat(40),
	verifierArtifactSha256: "c".repeat(64),
	budgetSha256: "d".repeat(64),
	policySha256: "e".repeat(64),
	provider: {
		provider: "commandcode",
		endpoint: "https://api.commandcode.ai/provider/v1",
		modelAlias: "deepseek/deepseek-v4.1-flash",
	},
	egress: { allowedHost: "api.commandcode.ai", generalInternet: false },
	credential: { brokerOnly: true, workerAccess: false },
};

async function startTransportBroker(options: {
	readonly missionDir: string;
	readonly workerToken: string;
	readonly proxyTcpMs?: number;
}): Promise<PodaOperationalBroker> {
	const broker = await startPodaOperationalBroker({
		missionId: "poda-real-transport-offline",
		sessionId: "session-real-transport-offline",
		executionId: "exec-real-transport-offline",
		expectedModel: "deepseek/deepseek-v4.1-flash",
		workerToken: options.workerToken,
		tokenExpiresAtEpochMs: Date.now() + 120_000,
		deadlineEpochMs: Date.now() + 120_000,
		budget: { maxGrossTokens: 20_000, maxNewTokens: 8_000 },
		requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 20 },
		script: [],
		upstreamMode: "real_provider",
		activation: activation as never,
		providerCredential: fakeCredential,
		missionDir: options.missionDir,
		transportTimeouts: {
			proxyTcpMs: options.proxyTcpMs ?? 3_000,
			proxyConnectMs: 5_000,
			tlsHandshakeMs: 5_000,
			requestSendMs: 3_000,
			responseHeadersMs: 1_200,
			streamIdleMs: 3_000,
		},
		brokerExtraEnv: { NODE_EXTRA_CA_CERTS: "/broker/test-ca.pem" },
	});
	writeFileSync(join(broker.brokerDir, "test-ca.pem"), readFileSync(join(fixtureDir, "ca.pem")));
	return broker;
}

function clientArgs(
	broker: PodaOperationalBroker,
	imageRef: string,
	workerToken: string,
	mode: string,
): string[] {
	return [
		"run",
		"--rm",
		"--pull=never",
		"--network",
		broker.networkName,
		"--mount",
		`type=bind,source=${fixtureMount},target=/app,readonly`,
		"--env",
		`PODA_WORKER_TOKEN=${workerToken}`,
		"--env",
		`PODA_TEST_MODE=${mode}`,
		imageRef,
		"node",
		"/app/client.cjs",
	];
}

async function runClient(
	broker: PodaOperationalBroker,
	imageRef: string,
	workerToken: string,
	mode: string,
): Promise<{ status?: number; text?: string; error?: string }> {
	const result = await runDocker(clientArgs(broker, imageRef, workerToken, mode));
	assert.equal(result.code, 0, `client failed: ${result.out}`);
	const line = result.out
		.trim()
		.split(/\r?\n/)
		.filter(Boolean)
		.at(-1);
	assert.ok(line, `client produced no output: ${result.out}`);
	return JSON.parse(line) as { status?: number; text?: string; error?: string };
}

function spawnClient(
	broker: PodaOperationalBroker,
	imageRef: string,
	workerToken: string,
	mode: string,
): Promise<string> {
	return new Promise((resolveExit, rejectExit) => {
		const child = spawn("docker", clientArgs(broker, imageRef, workerToken, mode), {
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", rejectExit);
		child.on("close", () => resolveExit(stdout || stderr));
	});
}

function scanDirectoryFor(root: string, needle: string): string[] {
	const hits: string[] = [];
	const walk = (path: string): void => {
		for (const entry of readdirSync(path)) {
			const abs = join(path, entry);
			const stat = statSync(abs);
			if (stat.isDirectory()) walk(abs);
			else if (stat.isFile()) {
				try {
					if (readFileSync(abs, "utf8").includes(needle)) hits.push(abs);
				} catch {
					// ignore binary
				}
			}
		}
	};
	walk(root);
	return hits;
}

test("P07.5 Pi executor labels real-provider mode without simulated/fictitious claims", (t) => {
	let piPackageDir: string;
	try {
		piPackageDir = resolvePilotsPiPackageDir();
	} catch {
		return t.skip("Pi 1.10.0 for the pilots unavailable");
	}
	if (!existsSync(piPackageDir)) return t.skip("local Pi package unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-real-label-"));
	const executor = new PodaDockerPiExecutor({
		missionId: "real-label-test",
		workspacePath: join(root, "workspace"),
		missionDir: root,
		brokerBaseUrl: "http://broker:8787/provider/v1",
		brokerNetwork: "internal-test-net",
		workerToken: "worker-token-test",
		upstreamMode: "real_provider",
		modelAlias: "deepseek/deepseek-v4.1-flash",
		tools: ["read", "write", "edit"],
		piPackageDir,
		maxWallClockMs: 1_000,
	});
	const text = readFileSync(join(root, "pi-agent", "models.json"), "utf8");
	assert.match(text, /CommandCode via broker/);
	assert.match(text, /PODA CommandCode model/);
	assert.equal(/fictitious/i.test(text), false);
	assert.equal(/simulated/i.test(text), false);
	assert.ok(executor);
});

test("P07.5 real transport exercises CONNECT/TLS/HTTP/SSE successfully and isolates failures, usage, timeouts and cancellation offline", async (t) => {
	const dockerVersion = await podaDockerProbe();
	if (dockerVersion.code !== 0) return t.skip(dockerVersion.out);
	const image = await resolveP07ImmutableLocalImage("node:24");
	const missionDir = mkdtempSync(join(tmpdir(), "poda-real-transport-"));
	const workerToken = "transport-worker-token-0123456789abcdef";
	const broker = await startTransportBroker({ missionDir, workerToken });
	let upstreamName = "";
	try {
		await broker.start();
		const proxyNetwork = broker.proxyNetworkName;
		assert.ok(proxyNetwork, "real provider broker must create a separate proxy network");
		// Offline test safety: keep the egress proxy off the public bridge so a
		// misresolved test host can never reach the real CommandCode endpoint.
		const proxyName = `poda-p07-5-egress-${broker.runId}`;
		const disconnectBridge = await runDocker(["network", "disconnect", "bridge", proxyName]);
		assert.equal(disconnectBridge.code, 0, `could not isolate test egress proxy: ${disconnectBridge.out}`);
		upstreamName = `poda-transport-upstream-${broker.runId}`;
		const upstreamStart = await runDocker([
			"run",
			"-d",
			"--pull=never",
			"--name",
			upstreamName,
			"--label",
			`${LAB_LABEL}=${broker.runId}`,
			"--user",
			"0:0",
			"--network",
			proxyNetwork!,
			"--network-alias",
			"api.commandcode.ai",
			"--mount",
			`type=bind,source=${fixtureMount},target=/app,readonly`,
			image.immutableRef,
			"node",
			"/app/upstream.cjs",
		]);
		assert.equal(upstreamStart.code, 0, `upstream start failed: ${upstreamStart.out}`);
		await waitFor(async () => {
			const logs = await runDocker(["logs", upstreamName]);
			return logs.out.includes("UPSTREAM_READY") ? true : null;
		});

		// 1. Full real transport success: CONNECT -> TLS -> HTTP -> SSE -> usage.
		const success = await runClient(broker, image.immutableRef, workerToken, "success");
		assert.equal(success.status, 200);
		assert.match(success.text ?? "", /real-test-stream/);
		assert.match(success.text ?? "", /\[DONE\]/);
		const records1 = await waitFor(() => {
			const records = broker.readAccounting();
			return records.length >= 1 ? records : null;
		});
		const completed = records1.find(
			(record) => record.requestSent === true && record.status === "completed",
		) as PodaBrokerAccountingRecord | undefined;
		assert.ok(completed, `completed record missing: ${JSON.stringify(records1)}`);
		assert.equal(completed.realProviderCalls, 1);
		assert.equal(completed.providerAttempted, true);
		assert.equal(completed.providerAttempts, 1);
		assert.equal(completed.requestSent, true);
		assert.equal(completed.responseHeadersReceived, true);
		assert.equal(completed.usageObserved, true);
		assert.equal(completed.settlement, "observed_provider_usage");
		assert.equal(completed.usage?.input, 123);
		assert.equal(completed.usage?.cached, 7);
		assert.equal(completed.usage?.output, 45);
		// The total equals input + output, which does not show whether the cached part is inside the input: with no cache
		// profile, the conservative policy charges it as outside (919ed71), so 123 + 7 + 45 gross and 123 + 45 new.
		assert.equal(completed.usage?.gross, 175);
		assert.equal(completed.usage?.newTokens, 168);
		assert.equal(completed.usage?.observed, true);
		assert.equal(completed.observedIdentity?.provider, "commandcode");
		assert.equal(completed.observedIdentity?.model, "deepseek/deepseek-v4.1-flash");
		assert.equal(completed.observedIdentity?.responseId, "chatcmpl-test-1");
		const transport = completed.transport as unknown as {
			proxyConnectOk: boolean;
			tlsHandshakeOk: boolean;
			requestSent: boolean;
			responseHeadersReceived: boolean;
			firstByteReceived: boolean;
			usageObserved: boolean;
			streamingObserved: boolean;
			failurePhase: string | null;
			phases: ReadonlyArray<{ phase: string; statusCode?: number; protocol?: string }>;
		};
		assert.equal(transport.proxyConnectOk, true);
		assert.equal(transport.tlsHandshakeOk, true);
		assert.equal(transport.requestSent, true);
		assert.equal(transport.responseHeadersReceived, true);
		assert.equal(transport.firstByteReceived, true);
		assert.equal(transport.usageObserved, true);
		assert.equal(transport.streamingObserved, true);
		assert.equal(transport.failurePhase, null);
		const phaseNames = transport.phases.map((phase) => phase.phase);
		for (const expected of [
			"broker_request_received",
			"proxy_tcp_connecting",
			"proxy_tcp_connected",
			"proxy_connect_sent",
			"proxy_connect_response",
			"tls_handshake_started",
			"tls_connected",
			"http_request_started",
			"http_request_sent",
			"provider_headers_received",
			"first_byte_received",
			"provider_stream_end",
			"stream_completed",
		]) {
			assert.ok(phaseNames.includes(expected), `missing transport phase ${expected}: ${phaseNames.join(",")}`);
		}
		assert.equal(
			transport.phases.find((phase) => phase.phase === "proxy_connect_response")?.statusCode,
			200,
		);
		assert.ok(
			String(transport.phases.find((phase) => phase.phase === "tls_connected")?.protocol ?? "").startsWith(
				"TLS",
			),
		);

		// 2. Missing usage fails closed and charges conservatively (not observed usage).
		const missingUsage = await runClient(broker, image.immutableRef, workerToken, "usage_missing");
		assert.equal(missingUsage.status, 200);
		const records2 = await waitFor(() => {
			const records = broker.readAccounting();
			return records.length >= 2 ? records : null;
		});
		const noUsage = records2[records2.length - 1];
		assert.equal(noUsage.status, "failed");
		assert.equal(noUsage.reason, "provider_usage_unobserved");
		assert.equal(noUsage.requestSent, true);
		assert.equal(noUsage.responseHeadersReceived, true);
		assert.equal(noUsage.usageObserved, false);
		assert.equal(noUsage.settlement, "conservative_usage_unobserved");

		// 2b. Client closes after the provider already sent usage, but before the answer was shown to be finished: since 919ed71
		// only a report proven final settles, so the whole reservation is charged and the partial report is not taken.
		const usageCancel = await runClient(broker, image.immutableRef, workerToken, "usage_then_abort");
		assert.equal(usageCancel.status, 200);
		assert.equal((usageCancel as { sawUsage?: boolean }).sawUsage, true);
		const records2b = await waitFor(() => {
			const records = broker.readAccounting();
			return records.length >= 3 ? records : null;
		});
		const cancelledObserved = records2b[records2b.length - 1];
		assert.equal(cancelledObserved.status, "cancelled");
		assert.equal(cancelledObserved.requestSent, true);
		assert.equal(cancelledObserved.responseHeadersReceived, true);
		assert.equal(cancelledObserved.usageObserved, false);
		assert.equal(cancelledObserved.settlement, "conservative_reservation_charge");
		assert.equal((cancelledObserved as { usageReport?: { usable?: boolean; reason?: string } }).usageReport?.usable, false);
		assert.equal((cancelledObserved as { usageReport?: { usable?: boolean; reason?: string } }).usageReport?.reason, "no evidence that the answer finished");
		const reservation = (cancelledObserved as { reservation?: { gross?: number; newTokens?: number } }).reservation;
		assert.ok(reservation && typeof reservation.gross === "number" && reservation.gross > 0);
		assert.equal(cancelledObserved.usage?.observed, false);
		assert.equal(cancelledObserved.usage?.gross, reservation.gross);
		assert.equal(cancelledObserved.usage?.newTokens, reservation.newTokens);
		assert.equal(cancelledObserved.observedIdentity?.provider, "commandcode");
		assert.equal(cancelledObserved.observedIdentity?.model, "deepseek/deepseek-v4.1-flash");
		assert.equal(cancelledObserved.observedIdentity?.responseId, "chatcmpl-test-cancel-usage");

		// 3. Provider HTTP error: worker gets fast sanitized 502; private body not persisted.
		const httpError = await runClient(broker, image.immutableRef, workerToken, "http_error");
		assert.equal(httpError.status, 502);
		assert.match(httpError.text ?? "", /provider_transport_failed/);
		assert.match(httpError.text ?? "", /provider_status_503/);
		assert.equal((httpError.text ?? "").includes("PROVIDER_PRIVATE_BODY_MARKER"), false);
		const records3 = await waitFor(() => {
			const records = broker.readAccounting();
			return records.length >= 4 ? records : null;
		});
		const providerError = records3[records3.length - 1];
		assert.equal(providerError.status, "failed");
		assert.match(String(providerError.reason ?? ""), /provider_http_status: provider_status_503/);
		assert.equal(podaProviderSampleFromBrokerRecord(providerError)?.retryAfterMs, 7000);
		assert.equal(providerError.requestSent, true);
		assert.equal(providerError.responseHeadersReceived, true);
		assert.equal(providerError.settlement, "conservative_reservation_charge");
		assert.equal(JSON.stringify(providerError).includes("PROVIDER_PRIVATE_BODY_MARKER"), false);

		// 4. Connection closes after request: broker returns a fast error rather than hanging.
		const closeAfter = await runClient(broker, image.immutableRef, workerToken, "close_after_request");
		assert.equal(closeAfter.status, 502);
		assert.match(closeAfter.text ?? "", /provider_transport_failed/);
		const records4 = await waitFor(() => {
			const records = broker.readAccounting();
			return records.length >= 5 ? records : null;
		});
		const closed = records4[records4.length - 1];
		assert.equal(closed.status, "failed");
		assert.equal(closed.responseHeadersReceived, false);
		assert.ok((closed.transport as { failurePhase?: string }).failurePhase);

		// 5. No response headers: internal phase timeout fires and worker fails fast.
		const startedHang = Date.now();
		const hang = await runClient(broker, image.immutableRef, workerToken, "hang_headers");
		const hangMs = Date.now() - startedHang;
		assert.equal(hang.status, 504);
		assert.match(hang.text ?? "", /transport_timeout:response_headers/);
		assert.ok(hangMs < 10_000, `hang_headers waited too long: ${hangMs}ms`);
		const records5 = await waitFor(() => {
			const records = broker.readAccounting();
			return records.length >= 6 ? records : null;
		});
		const timedOut = records5[records5.length - 1];
		assert.equal(timedOut.status, "failed");
		assert.match(String(timedOut.reason ?? ""), /transport_timeout:response_headers/);
		assert.equal(timedOut.requestSent, true);
		assert.equal(timedOut.responseHeadersReceived, false);
		assert.equal(timedOut.settlement, "conservative_reservation_charge");
		const timedTransport = timedOut.transport as unknown as {
			failurePhase: string;
			phases: Array<{ phase: string }>;
		};
		assert.equal(timedTransport.failurePhase, "response_headers");
		assert.ok(timedTransport.phases.some((phase) => phase.phase === "http_request_sent"));

		// 6. Cancellation during a slow stream destroys the transport and settles conservatively.
		const clientPromise = spawnClient(broker, image.immutableRef, workerToken, "slow_stream");
		await waitFor(() => {
			const status = broker.readStatus();
			return status?.active === 1 ? status : null;
		});
		// An open request is not a stream yet: cancel once the upstream has answered.
		for (let attempt = 0; !(await runDocker(["logs", upstreamName])).out.includes("REQUEST_MODE slow_stream"); attempt += 1) {
			assert.ok(attempt < 100, "the upstream never got the request");
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
		broker.cancel("offline_test_cancel");
		await clientPromise;
		const records6 = await waitFor(() => {
			const records = broker.readAccounting();
			return records.length >= 7 ? records : null;
		});
		const cancelled = records6[records6.length - 1];
		assert.equal(cancelled.status, "cancelled");
		assert.equal(cancelled.requestSent, true);
		assert.equal(cancelled.responseHeadersReceived, true);
		assert.equal(cancelled.usageObserved, false);
		assert.equal(cancelled.settlement, "conservative_reservation_charge");
		const cancelledTransport = cancelled.transport as unknown as {
			firstByteReceived: boolean;
			streamingObserved: boolean;
			phases: Array<{ phase: string }>;
		};
		assert.equal(cancelledTransport.firstByteReceived, true);
		assert.equal(cancelledTransport.streamingObserved, true);
		// The upstream writes every 120 ms.
		assert.ok((cancelled.transport?.longestStreamGapMs ?? 0) >= 100);
		const cancelledPhases = cancelledTransport.phases.map((phase) => phase.phase);
		assert.ok(cancelledPhases.includes("cancel_requested"));
		assert.ok(cancelledPhases.includes("cancelled"));

		const upstreamLogs = await runDocker(["logs", upstreamName]);
		assert.match(upstreamLogs.out, /REQUEST_MODE success/);
		assert.match(upstreamLogs.out, /SESSION_HEADER present/, "every request carries the session Command Code requires");
		assert.doesNotMatch(upstreamLogs.out, /SESSION_HEADER missing/);
		const sessionValues = new Set([...upstreamLogs.out.matchAll(/SESSION_HEADER present (\S+)/g)].map((match) => match[1]));
		assert.equal(sessionValues.size, 1, "one session for the whole mission, the same on every request");
		assert.match([...sessionValues][0]!, /^[\x21-\x7e]{1,256}$/);
		assert.match(upstreamLogs.out, /REQUEST_MODE usage_missing/);
		assert.match(upstreamLogs.out, /REQUEST_MODE usage_then_hold/);
		assert.match(upstreamLogs.out, /REQUEST_MODE http_error/);
		assert.match(upstreamLogs.out, /REQUEST_MODE close_after_request/);
		assert.match(upstreamLogs.out, /REQUEST_MODE hang_headers/);
		assert.match(upstreamLogs.out, /REQUEST_MODE slow_stream/);
	} finally {
		if (upstreamName) await runDocker(["rm", "-f", upstreamName]).catch(() => {});
		await broker.stop().catch(() => {});
	}
	const leakedCredential = scanDirectoryFor(missionDir, fakeCredential);
	assert.deepEqual(leakedCredential, [], `credential leaked into ${leakedCredential.join(", ")}`);
});

test("P07.5 real transport pre-send proxy failure distinguishes attempt from sent request and releases the reservation", async (t) => {
	const dockerVersion = await podaDockerProbe();
	if (dockerVersion.code !== 0) return t.skip(dockerVersion.out);
	const image = await resolveP07ImmutableLocalImage("node:24");
	const missionDir = mkdtempSync(join(tmpdir(), "poda-real-transport-presend-"));
	const workerToken = "transport-worker-token-presend-0123456789";
	const broker = await startTransportBroker({ missionDir, workerToken, proxyTcpMs: 900 });
	try {
		await broker.start();
		const proxyName = `poda-p07-5-egress-${broker.runId}`;
		const stopProxy = await runDocker(["rm", "-f", proxyName]);
		assert.equal(stopProxy.code, 0, `could not remove test proxy: ${stopProxy.out}`);
		const result = await runClient(broker, image.immutableRef, workerToken, "success");
		assert.equal(result.status, 502);
		assert.match(result.text ?? "", /provider_transport_failed/);
		const records = await waitFor(() => {
			const current = broker.readAccounting();
			return current.length >= 1 ? current : null;
		});
		const failed = records[records.length - 1];
		assert.equal(failed.status, "failed");
		assert.equal(failed.providerAttempted, true);
		assert.equal(failed.providerAttempts, 1);
		assert.equal(failed.requestSent, false);
		assert.equal(failed.responseHeadersReceived, false);
		assert.equal(failed.realProviderCalls, 0);
		assert.equal(failed.settlement, "reservation_released_before_send");
		assert.equal(failed.usage?.gross, 0);
		assert.equal(failed.usage?.newTokens, 0);
		assert.deepEqual(failed.budgetAfter, { settledGross: 0, settledNewTokens: 0 });
		const transport = failed.transport as unknown as {
			proxyConnectOk: boolean;
			tlsHandshakeOk: boolean;
			requestSent: boolean;
			failurePhase: string;
			phases: Array<{ phase: string }>;
		};
		assert.equal(transport.proxyConnectOk, false);
		assert.equal(transport.tlsHandshakeOk, false);
		assert.equal(transport.requestSent, false);
		assert.equal(transport.failurePhase, "proxy_tcp_connect");
	} finally {
		await broker.stop().catch(() => {});
	}
	const leakedCredential = scanDirectoryFor(missionDir, fakeCredential);
	assert.deepEqual(leakedCredential, [], `credential leaked into ${leakedCredential.join(", ")}`);
});


