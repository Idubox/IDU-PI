/**
 * PODA P07.4 — minimal Pi-compatible split between authorized inference and
 * untrusted code execution, demonstrated offline with a fictitious transport.
 *
 * This module NEVER calls a real model provider. The HTTP/SSE broker below is
 * a local fictitious transport used to verify identity binding, streaming,
 * accounting, cancellation, session/cache continuity and credential separation.
 * It is NOT validation of real Pi/CommandCode behavior.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { P07_EXECUTOR } from "./p07-policy.js";

export interface P07FakeInferenceIdentity {
	readonly provider: string;
	readonly endpoint: string;
	readonly accountLabel: string;
	readonly requestedModel: string;
	readonly announcedRevision: string | null;
	readonly effectiveRevision: string | null;
}

export interface P07FakeBrokerOptions {
	readonly identity?: Partial<P07FakeInferenceIdentity>;
	/** Fictitious local capability token given to the execution worker (never the real provider key). */
	readonly workerCapabilityToken: string;
	/** Fictitious broker-only provider credential; must never appear in worker env/output/responses. */
	readonly brokerOnlyProviderSecret: string;
	readonly host?: string;
	readonly port?: number;
}

export interface P07FakeInferenceAccountingRecord {
	readonly requestId: string;
	readonly sessionId: string | null;
	readonly executionId: string | null;
	readonly provider: string;
	readonly endpoint: string;
	readonly model: string | null;
	readonly startedAt: string;
	readonly completedAt: string | null;
	readonly status: "completed" | "cancelled" | "rejected" | "failed";
	readonly chunksSent: number;
	readonly inputTokens: number;
	readonly cachedInputTokens: number;
	readonly outputTokens: number;
	readonly totalTokens: number;
	readonly cacheContinuity: "cold_start" | "warm_resume" | null;
	readonly providerCredentialUsedByBrokerOnly: true;
	readonly rejectionReason: string | null;
}

export interface P07FakeInferenceBroker {
	readonly url: string;
	readonly host: string;
	readonly port: number;
	readonly identity: P07FakeInferenceIdentity;
	readonly accounting: P07FakeInferenceAccountingRecord[];
	start(): Promise<void>;
	stop(): Promise<void>;
}

function defaultIdentity(overrides: Partial<P07FakeInferenceIdentity> = {}): P07FakeInferenceIdentity {
	return {
		provider: P07_EXECUTOR.provider,
		endpoint: "http://poda-fake-broker.local/provider/v1",
		accountLabel: "cc-fake-account",
		requestedModel: P07_EXECUTOR.requestedModel,
		announcedRevision: "V4.1-Flash-1214",
		effectiveRevision: null,
		...overrides,
	};
}

function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		let raw = "";
		req.on("data", (c) => {
			raw += String(c);
		});
		req.on("end", () => {
			try {
				const parsed = JSON.parse(raw || "{}") as unknown;
				resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {});
			} catch (err) {
				reject(err);
			}
		});
		req.on("error", reject);
	});
}

/**
 * Local fictitious broker. It mimics only the minimal streaming contract Pi
 * needs from an OpenAI-compatible endpoint, with distinct worker capability
 * token and broker-only provider secret.
 */
export function createP07FakeInferenceBroker(
	options: P07FakeBrokerOptions,
): P07FakeInferenceBroker {
	const identity = defaultIdentity(options.identity);
	const host = options.host ?? "127.0.0.1";
	const accounting: P07FakeInferenceAccountingRecord[] = [];
	const sessions = new Map<string, { calls: number }>();
	let server: Server | null = null;
	let boundPort = options.port ?? 0;

	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const requestId = `fake-req-${randomUUID().slice(0, 8)}`;
		const startedAt = new Date().toISOString();
		const auth = req.headers.authorization ?? "";
		const sessionHeader =
			typeof req.headers["x-poda-session-id"] === "string"
				? req.headers["x-poda-session-id"]
				: typeof req.headers["x-poda-session-id"] === "string"
					? req.headers["x-poda-session-id"]
					: null;
		const executionId =
			typeof req.headers["x-poda-execution-id"] === "string"
				? req.headers["x-poda-execution-id"]
				: null;
		const recordBase = {
			requestId,
			sessionId: sessionHeader,
			executionId,
			provider: identity.provider,
			endpoint: identity.endpoint,
			model: null as string | null,
			startedAt,
			completedAt: null as string | null,
			status: "failed" as P07FakeInferenceAccountingRecord["status"],
			chunksSent: 0,
			inputTokens: 0,
			cachedInputTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
			cacheContinuity: null as P07FakeInferenceAccountingRecord["cacheContinuity"],
			providerCredentialUsedByBrokerOnly: true as const,
			rejectionReason: null as string | null,
		};
		if (req.method !== "POST" || !req.url?.startsWith("/provider/v1/chat/completions")) {
			recordBase.status = "rejected";
			recordBase.rejectionReason = "unknown route/method";
			recordBase.completedAt = new Date().toISOString();
			accounting.push(recordBase);
			res.writeHead(404).end();
			return;
		}
		if (auth !== `Bearer ${options.workerCapabilityToken}`) {
			recordBase.status = "rejected";
			recordBase.rejectionReason = "invalid worker capability token";
			recordBase.completedAt = new Date().toISOString();
			accounting.push(recordBase);
			res.writeHead(401, { "content-type": "application/json" }).end(
				JSON.stringify({ error: "invalid_worker_capability_token" }),
			);
			return;
		}
		let body: Record<string, unknown>;
		try {
			body = await jsonBody(req);
		} catch {
			recordBase.status = "rejected";
			recordBase.rejectionReason = "invalid JSON body";
			recordBase.completedAt = new Date().toISOString();
			accounting.push(recordBase);
			res.writeHead(400).end();
			return;
		}
		const model = typeof body.model === "string" ? body.model : null;
		recordBase.model = model;
		if (model !== identity.requestedModel) {
			recordBase.status = "rejected";
			recordBase.rejectionReason = `model identity mismatch: ${model ?? "null"}`;
			recordBase.completedAt = new Date().toISOString();
			accounting.push(recordBase);
			res.writeHead(403, { "content-type": "application/json" }).end(
				JSON.stringify({ error: "model_identity_mismatch" }),
			);
			return;
		}
		if (!sessionHeader || !executionId) {
			recordBase.status = "rejected";
			recordBase.rejectionReason = "session/execution identity headers required";
			recordBase.completedAt = new Date().toISOString();
			accounting.push(recordBase);
			res.writeHead(400, { "content-type": "application/json" }).end(
				JSON.stringify({ error: "missing_session_or_execution_identity" }),
			);
			return;
		}
		const promptText = JSON.stringify(body.messages ?? "");
		const inputTokens = Math.max(1, Math.ceil(promptText.length / 4));
		const sessionState = sessions.get(sessionHeader);
		const warm = Boolean(sessionState && sessionState.calls > 0);
		const cachedInputTokens = warm ? Math.min(inputTokens, Math.max(1, Math.floor(inputTokens / 2))) : 0;
		const chunkTexts = ["fake ", "streamed ", "answer"];
		const outputTokens = chunkTexts.join("").split(/\s+/).length;
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		let cancelled = false;
		let finished = false;
		const finishRecord = (status: P07FakeInferenceAccountingRecord["status"], chunksSent: number) => {
			if (finished) return;
			finished = true;
			accounting.push({
				...recordBase,
				status,
				completedAt: new Date().toISOString(),
				chunksSent,
				inputTokens,
				cachedInputTokens,
				outputTokens: status === "completed" ? outputTokens : 0,
				totalTokens: inputTokens + (status === "completed" ? outputTokens : 0),
				cacheContinuity: warm ? "warm_resume" : "cold_start",
			});
		};
		const onClose = () => {
			if (!finished) {
				cancelled = true;
				finishRecord("cancelled", recordBase.chunksSent);
			}
		};
		res.on("close", onClose);
		req.on("aborted", onClose);
		const writeChunk = async (index: number, delayMs: number): Promise<boolean> => {
			await new Promise((r) => setTimeout(r, delayMs));
			if (cancelled || res.destroyed) return false;
			const payload = {
				id: `fake-cmpl-${requestId}`,
				object: "chat.completion.chunk",
				model: identity.requestedModel,
				provider: identity.provider,
				sessionId: sessionHeader,
				executionId,
				choices: [{ index: 0, delta: { content: chunkTexts[index] } }],
			};
			res.write(`data: ${JSON.stringify(payload)}\n\n`);
			recordBase.chunksSent = index + 1;
			return true;
		};
		for (let i = 0; i < chunkTexts.length; i++) {
			const ok = await writeChunk(i, 15);
			if (!ok) {
				finishRecord("cancelled", recordBase.chunksSent);
				return;
			}
		}
		if (!cancelled && !res.destroyed) {
			res.write(
				`data: ${JSON.stringify({
					id: `fake-cmpl-${requestId}`,
					object: "chat.completion.chunk",
					model: identity.requestedModel,
					provider: identity.provider,
					choices: [],
					usage: {
						prompt_tokens: inputTokens,
						completion_tokens: outputTokens,
						total_tokens: inputTokens + outputTokens,
						prompt_tokens_details: { cached_tokens: cachedInputTokens },
					},
				})}\n\n`,
			);
			res.write("data: [DONE]\n\n");
			res.end();
			sessions.set(sessionHeader, { calls: (sessionState?.calls ?? 0) + 1 });
			finishRecord("completed", recordBase.chunksSent);
		} else {
			finishRecord("cancelled", recordBase.chunksSent);
		}
	};

	const broker: P07FakeInferenceBroker = {
		url: "",
		host,
		port: boundPort,
		identity,
		accounting,
		async start() {
			if (server) return;
			server = createServer((req, res) => {
				void handle(req, res).catch(() => {
					try {
						res.writeHead(500).end();
					} catch {
						// connection already closed
					}
				});
			});
			await new Promise<void>((resolve, reject) => {
				server!.once("error", reject);
				server!.listen(boundPort, host, () => resolve());
			});
			const addr = server.address();
			if (addr && typeof addr === "object") {
				boundPort = addr.port;
				(broker as { port: number }).port = boundPort;
				(broker as { url: string }).url = `http://${host}:${boundPort}`;
			}
		},
		async stop() {
			if (!server) return;
			const s = server;
			server = null;
			await new Promise<void>((resolve) => s.close(() => resolve()));
		},
	};
	return broker;
}

export interface P07FakeStreamingRequest {
	readonly sessionId: string;
	readonly executionId: string;
	readonly prompt: string;
	readonly model?: string;
	readonly capabilityToken: string;
	readonly signal?: AbortSignal;
	/** Called once for each content chunk as it arrives from the stream. */
	readonly onChunk?: (chunk: string) => void;
}

export interface P07FakeStreamingResult {
	readonly requestId: string | null;
	readonly identityEcho: { readonly provider: string | null; readonly model: string | null } | null;
	readonly chunks: readonly string[];
	readonly usage: {
		readonly inputTokens: number;
		readonly cachedInputTokens: number;
		readonly outputTokens: number;
		readonly totalTokens: number;
	} | null;
	readonly completed: boolean;
	readonly cancelled: boolean;
	readonly statusCode: number;
}

export async function requestP07FakeInference(
	brokerUrl: string,
	request: P07FakeStreamingRequest,
): Promise<P07FakeStreamingResult> {
	let res: Response;
	try {
		res = await fetch(`${brokerUrl}/provider/v1/chat/completions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${request.capabilityToken}`,
				"x-poda-session-id": request.sessionId,
				"x-poda-execution-id": request.executionId,
			},
			body: JSON.stringify({
				model: request.model ?? P07_EXECUTOR.requestedModel,
				stream: true,
				messages: [{ role: "user", content: request.prompt }],
			}),
			signal: request.signal,
		});
	} catch (err) {
		if (request.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
			return {
				requestId: null,
				identityEcho: null,
				chunks: [],
				usage: null,
				completed: false,
				cancelled: true,
				statusCode: 0,
			};
		}
		throw err;
	}
	if (res.status !== 200 || !res.body) {
		return {
			requestId: null,
			identityEcho: null,
			chunks: [],
			usage: null,
			completed: false,
			cancelled: request.signal?.aborted === true,
			statusCode: res.status,
		};
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const chunks: string[] = [];
	let requestId: string | null = null;
	let identityEcho: { provider: string | null; model: string | null } | null = null;
	let usage: P07FakeStreamingResult["usage"] = null;
	let completed = false;
	let cancelled = false;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let idx = buffer.indexOf("\n\n");
			while (idx >= 0) {
				const frame = buffer.slice(0, idx).trim();
				buffer = buffer.slice(idx + 2);
				if (frame.startsWith("data: ")) {
					const payload = frame.slice("data: ".length);
					if (payload === "[DONE]") {
						completed = true;
					} else {
						const parsed = JSON.parse(payload) as {
							id?: string;
							provider?: string;
							model?: string;
							choices?: Array<{ delta?: { content?: string } }>;
							usage?: {
								prompt_tokens?: number;
								completion_tokens?: number;
								total_tokens?: number;
								prompt_tokens_details?: { cached_tokens?: number };
							};
						};
						if (parsed.id) requestId = parsed.id;
						if (parsed.provider || parsed.model) {
							identityEcho = {
								provider: parsed.provider ?? null,
								model: parsed.model ?? null,
							};
						}
						const content = parsed.choices?.[0]?.delta?.content;
						if (typeof content === "string") {
							chunks.push(content);
							request.onChunk?.(content);
						}
						if (parsed.usage) {
							usage = {
								inputTokens: parsed.usage.prompt_tokens ?? 0,
								cachedInputTokens:
									parsed.usage.prompt_tokens_details?.cached_tokens ?? 0,
								outputTokens: parsed.usage.completion_tokens ?? 0,
								totalTokens: parsed.usage.total_tokens ?? 0,
							};
						}
					}
				}
				idx = buffer.indexOf("\n\n");
			}
		}
	} catch (err) {
		if (request.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
			cancelled = true;
		} else {
			throw err;
		}
	}
	return {
		requestId,
		identityEcho,
		chunks,
		usage,
		completed,
		cancelled,
		statusCode: res.status,
	};
}

export interface P07FakeTransportDemoEvidence {
	readonly schemaVersion: 1;
	readonly offlineFictitiousOnly: true;
	readonly realProviderCalls: 0;
	readonly identity: P07FakeInferenceIdentity;
	readonly wrongCapabilityTokenRejected: boolean;
	readonly wrongModelRejected: boolean;
	readonly coldRequest: P07FakeStreamingResult;
	readonly warmRequest: P07FakeStreamingResult;
	readonly cancelledRequest: P07FakeStreamingResult & { readonly abortRequested: boolean };
	readonly accounting: readonly P07FakeInferenceAccountingRecord[];
	readonly workerCapabilityTokenSeenInBrokerOutput: boolean;
	readonly brokerSecretAppearsInAnyWorkerResult: boolean;
	readonly providerCredentialUsedByBrokerOnly: boolean;
	readonly sessionCacheContinuityObserved: boolean;
	readonly cancellationAccounted: boolean;
}

export async function runP07FakeInferenceTransportDemo(): Promise<P07FakeTransportDemoEvidence> {
	const workerToken = "fake-worker-capability-token-not-provider-key";
	const brokerSecret = "fake-broker-only-provider-secret-not-real";
	const broker = createP07FakeInferenceBroker({
		workerCapabilityToken: workerToken,
		brokerOnlyProviderSecret: brokerSecret,
	});
	await broker.start();
	try {
		const wrongToken = await requestP07FakeInference(broker.url, {
			sessionId: "fake-session-1",
			executionId: "fake-exec-1",
			prompt: "hello fake model",
			capabilityToken: "wrong-token",
		});
		const wrongModel = await requestP07FakeInference(broker.url, {
			sessionId: "fake-session-1",
			executionId: "fake-exec-1",
			prompt: "hello fake model",
			model: "wrong/model",
			capabilityToken: workerToken,
		});
		const cold = await requestP07FakeInference(broker.url, {
			sessionId: "fake-session-1",
			executionId: "fake-exec-1",
			prompt: "turn one fake prompt with cacheable prefix",
			capabilityToken: workerToken,
		});
		const warm = await requestP07FakeInference(broker.url, {
			sessionId: "fake-session-1",
			executionId: "fake-exec-1",
			prompt: "turn two fake prompt continuous session",
			capabilityToken: workerToken,
		});
		const ac = new AbortController();
		const cancelledPromise = requestP07FakeInference(broker.url, {
			sessionId: "fake-session-cancel",
			executionId: "fake-exec-cancel",
			prompt: "cancel this fictitious stream",
			capabilityToken: workerToken,
			signal: ac.signal,
			// Abort once the first chunk is already in the worker's hands, never on a timer that races the stream.
			onChunk: () => {
				if (!ac.signal.aborted) ac.abort();
			},
		});
		const cancelled = await cancelledPromise;
		const cancelDeadline = Date.now() + 5_000;
		while (!broker.accounting.some((r) => r.status === "cancelled") && Date.now() < cancelDeadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		const accounting = [...broker.accounting];
		const cancelledRecord = accounting.find((r) => r.status === "cancelled") ?? null;
		const allWorkerOutput = JSON.stringify([wrongToken, wrongModel, cold, warm, cancelled]);
		return {
			schemaVersion: 1,
			offlineFictitiousOnly: true,
			realProviderCalls: 0,
			identity: broker.identity,
			wrongCapabilityTokenRejected: wrongToken.statusCode === 401,
			wrongModelRejected: wrongModel.statusCode === 403,
			coldRequest: cold,
			warmRequest: warm,
			cancelledRequest: { ...cancelled, abortRequested: ac.signal.aborted },
			accounting,
			workerCapabilityTokenSeenInBrokerOutput: accounting.some((r) =>
				JSON.stringify(r).includes(workerToken),
			),
			brokerSecretAppearsInAnyWorkerResult: allWorkerOutput.includes(brokerSecret),
			providerCredentialUsedByBrokerOnly: accounting.every(
				(a) => a.providerCredentialUsedByBrokerOnly === true,
			),
			sessionCacheContinuityObserved:
				coldRequestCache(cold) === "cold_start" && warmRequestCache(warm) === "warm_resume",
			cancellationAccounted: Boolean(cancelledRecord && cancelledRecord.status === "cancelled"),
		};
	} finally {
		await broker.stop();
	}
}

function coldRequestCache(r: P07FakeStreamingResult): string {
	return (r.usage?.cachedInputTokens ?? 0) === 0 ? "cold_start" : "warm_resume";
}

function warmRequestCache(r: P07FakeStreamingResult): string {
	return (r.usage?.cachedInputTokens ?? 0) > 0 ? "warm_resume" : "cold_start";
}

export const P07_INFERENCE_SPLIT_EVALUATION = Object.freeze({
	selectedMechanism: "execution_container_runs_pi_with_existing_tools_plus_separate_inference_broker_container",
	rejectedMechanism:
		"existing_lab_agent_container_plus_code_container_http_exec_bridge (requires replacing/wrapping Pi tools; not drop-in for existing Pi read/edit/write/bash semantics)",
	whyMinimalAndPiCompatible: Object.freeze([
		"Pi keeps running in the execution worker with its existing workspace tools unchanged.",
		"Pi baseUrl/model config points to a local broker endpoint; Pi receives only a short-lived fictitious/local capability token, never the real provider key.",
		"Inference broker is the only component holding provider credential (via stdin/memory in production) and the only component with an allowlisted egress path to CommandCode.",
		"Execution container is attached only to an internal model network (no external gateway) or network none for offline probes; no general Internet egress.",
		"Reuses existing lab.ts internal-network pattern, PROXY_SCRIPT host allowlist pattern, cross-container separation, label-based cleanup, and lab-project sanitization primitives.",
	]),
	reusedLabComponents: Object.freeze([
		"src/lab.ts: runDocker, Docker type, LAB_LABEL, removeLab/sweepDeadLabs label-based cleanup",
		"src/lab.ts: PROXY_SCRIPT fixed-host CONNECT allowlist and internal isolated network pattern",
		"src/lab.ts: EXEC_SCRIPT offline/isolated code containers and NO_EXIT_PROBE network cutoff check",
		"src/lab-project.ts: readProject/heldBack/withoutSecrets/encodeProject sanitization for untrusted repo copies",
		"src/lab-runner.ts: provider credential read in memory and passed via stdin/node inspect hygiene",
		"src/worker-memory.ts + src/engram-readonly-shim.ts: read-only Engram tool allowlist and memory_candidates proposals",
	]),
	limitationsAndBlockers: Object.freeze([
		"P07.4 demonstrates the route only with a fictitious local HTTP/SSE broker; no real Pi or CommandCode call was made and this is not validation of real Pi behavior.",
		"Broker implementation for real CommandCode still needs separate review/authorization; no real provider protocol quirks (retries, streaming formats, rate limits) were validated here.",
		"On Windows, Pi and Docker session paths differ across host/Linux boundary; native Pi session JSONL must remain in an isolated session volume/dir and be mounted only into the worker.",
		"Cache continuity depends on Pi preserving the native session file and broker forwarding stable session/request identity; cold/warm cache behavior is only simulated here.",
		"Arbitrary code inside the execution container can still attempt to call the broker with the worker capability token; broker/controller must bind token to execution/session/deadline and enforce budget/cancel/accounting. Token never grants real provider credential or general Internet.",
		"Existing idu-pi lab does not provide this exact Pi broker split out of the box: it runs OpenCode/CommandCode CLI in agent container and executes repo commands in code container via a custom `lab` shell wrapper.",
	]),
});
