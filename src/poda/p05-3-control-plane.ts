import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { QuotaMeter, QuotaModelAvailability, QuotaSnapshot, QuotaWindow } from "../types.js";

export type P053QuotaHarness = "commandcode" | "codex";
export type P053ExecutorHarness = "pi" | "codex";

export const P053_QUOTA_HARNESS_EXECUTOR: Readonly<Record<P053QuotaHarness, P053ExecutorHarness>> = {
	commandcode: "pi",
	codex: "codex",
};
export const P053_QUOTA_PROVENANCE_SOURCES: Readonly<Record<P053QuotaHarness, string>> = {
	commandcode: "external_commandcode_billing_gate",
	codex: "external_codex_quota_source",
};
export const P053_CONTROL_PLANE_TRANSPORT = "control_plane_file_ipc" as const;

const MAX_SNAPSHOT_BYTES = 16_384;
const MAX_METERS = 16;
const MAX_WINDOWS = 16;
const MAX_MODELS = 64;
const MAX_STRING = 256;

export interface P053ControlPlaneQuotaRequest {
	schemaVersion: 1;
	requestId: string;
	experimentRunId: string;
	executorHarness: P053ExecutorHarness;
	quotaHarness: P053QuotaHarness;
	account: string;
	requestedAt: string;
}

export interface P053ControlPlaneQuotaMeasurement {
	schemaVersion: 1;
	ok: true;
	requestId: string;
	experimentRunId: string;
	executorHarness: P053ExecutorHarness;
	quotaHarness: P053QuotaHarness;
	account: string;
	capturedAt: string;
	provenance: {
		source: string;
		sourceId: string;
		transport: typeof P053_CONTROL_PLANE_TRANSPORT;
		respondedAt: string;
	};
	snapshot: QuotaSnapshot;
}

export interface P053ControlPlaneQuotaErrorResponse {
	schemaVersion: 1;
	ok: false;
	requestId: string;
	error: string;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) {
			throw new Error(`CONTROL_PLANE_QUOTA_UNEXPECTED_FIELD: ${label}.${key}`);
		}
	}
}

function assertShortString(v: unknown, label: string): string {
	if (typeof v !== "string" || v.length === 0 || v.length > MAX_STRING) {
		throw new Error(`CONTROL_PLANE_QUOTA_INVALID_FIELD: ${label}`);
	}
	return v;
}

/** Whitelist reconstruction: never forward arbitrary provider/source keys into the cockpit. */
export function cloneSanitizedQuotaSnapshot(raw: unknown): QuotaSnapshot {
	if (!isRecord(raw)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_SNAPSHOT: not an object");
	assertOnlyKeys(
		raw,
		["source", "harness", "billingModel", "plan", "meters", "capturedAt", "stale", "unknownReason"],
		"snapshot",
	);
	const jsonLength = JSON.stringify(raw).length;
	if (jsonLength > MAX_SNAPSHOT_BYTES) {
		throw new Error(`CONTROL_PLANE_QUOTA_INVALID_SNAPSHOT: too large (${jsonLength} bytes)`);
	}
	const source = assertShortString(raw.source, "snapshot.source");
	const harness = assertShortString(raw.harness, "snapshot.harness");
	if (raw.billingModel !== null && raw.billingModel !== "plan" && raw.billingModel !== "api" && raw.billingModel !== "subscription") {
		throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: snapshot.billingModel");
	}
	if (raw.plan !== null && (typeof raw.plan !== "string" || raw.plan.length > MAX_STRING)) {
		throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: snapshot.plan");
	}
	const capturedAt = assertShortString(raw.capturedAt, "snapshot.capturedAt");
	if (!Number.isFinite(Date.parse(capturedAt))) {
		throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: snapshot.capturedAt");
	}
	if (typeof raw.stale !== "boolean") throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: snapshot.stale");
	if (raw.unknownReason !== null && (typeof raw.unknownReason !== "string" || raw.unknownReason.length > MAX_STRING)) {
		throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: snapshot.unknownReason");
	}
	if (!isRecord(raw.meters)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: snapshot.meters");
	const meterEntries = Object.entries(raw.meters);
	if (meterEntries.length > MAX_METERS) throw new Error("CONTROL_PLANE_QUOTA_INVALID_SNAPSHOT: too many meters");
	const meters: Record<string, QuotaMeter> = {};
	for (const [meterId, meterRaw] of meterEntries) {
		if (!isRecord(meterRaw)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: meter");
		assertOnlyKeys(meterRaw, ["id", "label", "windows", "models"], `meter.${meterId}`);
		const id = assertShortString(meterRaw.id, `meter.${meterId}.id`);
		const label = assertShortString(meterRaw.label, `meter.${meterId}.label`);
		if (!isRecord(meterRaw.windows)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: meter.windows");
		const windowEntries = Object.entries(meterRaw.windows);
		if (windowEntries.length > MAX_WINDOWS) throw new Error("CONTROL_PLANE_QUOTA_INVALID_SNAPSHOT: too many windows");
		const windows: Record<string, QuotaWindow> = {};
		for (const [windowId, windowRaw] of windowEntries) {
			if (!isRecord(windowRaw)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: window");
			assertOnlyKeys(windowRaw, ["remainingPercent", "resetsAt", "resetsInSeconds", "windowSeconds"], `window.${windowId}`);
			const remainingPercent = windowRaw.remainingPercent;
			if (remainingPercent !== null && (typeof remainingPercent !== "number" || !Number.isFinite(remainingPercent))) {
				throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: window.remainingPercent");
			}
			if (windowRaw.resetsAt !== null && (typeof windowRaw.resetsAt !== "string" || windowRaw.resetsAt.length > MAX_STRING)) {
				throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: window.resetsAt");
			}
			for (const numericKey of ["resetsInSeconds", "windowSeconds"] as const) {
				const n = windowRaw[numericKey];
				if (n !== null && (typeof n !== "number" || !Number.isFinite(n) || n < 0)) {
					throw new Error(`CONTROL_PLANE_QUOTA_INVALID_FIELD: window.${numericKey}`);
				}
			}
			windows[windowId] = {
				remainingPercent: remainingPercent as number | null,
				resetsAt: windowRaw.resetsAt as string | null,
				resetsInSeconds: windowRaw.resetsInSeconds as number | null,
				windowSeconds: windowRaw.windowSeconds as number | null,
			};
		}
		let models: Record<string, QuotaModelAvailability> | undefined;
		if (meterRaw.models !== undefined) {
			if (!isRecord(meterRaw.models)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: meter.models");
			const modelEntries = Object.entries(meterRaw.models);
			if (modelEntries.length > MAX_MODELS) throw new Error("CONTROL_PLANE_QUOTA_INVALID_SNAPSHOT: too many models");
			models = {};
			for (const [modelId, modelRaw] of modelEntries) {
				if (!isRecord(modelRaw)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: model");
				assertOnlyKeys(modelRaw, ["available", "note"], `model.${modelId}`);
				if (modelRaw.available !== null && typeof modelRaw.available !== "boolean") {
					throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: model.available");
				}
				if (modelRaw.note !== null && (typeof modelRaw.note !== "string" || modelRaw.note.length > MAX_STRING)) {
					throw new Error("CONTROL_PLANE_QUOTA_INVALID_FIELD: model.note");
				}
				models[modelId] = { available: modelRaw.available as boolean | null, note: modelRaw.note as string | null };
			}
		}
		meters[meterId] = models ? { id, label, windows, models } : { id, label, windows };
	}
	return {
		source,
		harness,
		billingModel: raw.billingModel as QuotaSnapshot["billingModel"],
		plan: raw.plan as string | null,
		meters,
		capturedAt,
		stale: raw.stale,
		unknownReason: raw.unknownReason as string | null,
	};
}

export interface P053ControlPlaneQuotaExpectations {
	requestId: string;
	experimentRunId: string;
	executorHarness: P053ExecutorHarness;
	quotaHarness: P053QuotaHarness;
	account: string;
	requestedAtMs: number;
	nowMs: number;
	maxMeasurementAgeMs?: number;
	maxFutureSkewMs?: number;
}

/** Fail closed on stale, future, missing, misbound, or unsanitized measurements. */
export function validateControlPlaneQuotaMeasurement(
	raw: unknown,
	expected: P053ControlPlaneQuotaExpectations,
): P053ControlPlaneQuotaMeasurement {
	if (!isRecord(raw)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_RESPONSE: not an object");
	if (raw.schemaVersion !== 1 || raw.ok !== true) throw new Error("CONTROL_PLANE_QUOTA_INVALID_RESPONSE: schema");
	assertOnlyKeys(
		raw,
		["schemaVersion", "ok", "requestId", "experimentRunId", "executorHarness", "quotaHarness", "account", "capturedAt", "provenance", "snapshot"],
		"response",
	);
	if (raw.requestId !== expected.requestId) throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: requestId mismatch");
	if (raw.experimentRunId !== expected.experimentRunId) throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: experimentRunId mismatch");
	if (raw.executorHarness !== expected.executorHarness) throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: executorHarness mismatch");
	if (raw.quotaHarness !== expected.quotaHarness) throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: quotaHarness mismatch");
	if (raw.account !== expected.account) throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: account mismatch");
	if (raw.executorHarness !== P053_QUOTA_HARNESS_EXECUTOR[expected.quotaHarness]) {
		throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: executor/quota harness pairing");
	}
	if (!isRecord(raw.provenance)) throw new Error("CONTROL_PLANE_QUOTA_INVALID_RESPONSE: provenance");
	assertOnlyKeys(raw.provenance, ["source", "sourceId", "transport", "respondedAt"], "provenance");
	if (raw.provenance.source !== P053_QUOTA_PROVENANCE_SOURCES[expected.quotaHarness]) {
		throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: provenance source");
	}
	if (raw.provenance.transport !== P053_CONTROL_PLANE_TRANSPORT) {
		throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: provenance transport");
	}
	if (typeof raw.provenance.respondedAt !== "string" || !Number.isFinite(Date.parse(raw.provenance.respondedAt))) {
		throw new Error("CONTROL_PLANE_QUOTA_INVALID_RESPONSE: provenance.respondedAt");
	}
	const snapshot = cloneSanitizedQuotaSnapshot(raw.snapshot);
	if (snapshot.harness !== expected.quotaHarness) throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: snapshot harness");
	if (snapshot.source !== raw.provenance.sourceId) throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: provenance sourceId");
	if (snapshot.stale) throw new Error("CONTROL_PLANE_QUOTA_STALE: snapshot flagged stale");
	if (snapshot.unknownReason !== null) throw new Error(`CONTROL_PLANE_QUOTA_UNAVAILABLE: ${snapshot.unknownReason}`);
	const capturedAt = assertShortString(raw.capturedAt, "response.capturedAt");
	if (capturedAt !== snapshot.capturedAt) throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: capturedAt mismatch");
	const capturedMs = Date.parse(capturedAt);
	const maxAgeMs = expected.maxMeasurementAgeMs ?? 30_000;
	const maxFutureSkewMs = expected.maxFutureSkewMs ?? 5_000;
	if (capturedMs < expected.requestedAtMs - 1_000) {
		throw new Error("CONTROL_PLANE_QUOTA_STALE: measurement predates request");
	}
	if (capturedMs - expected.nowMs > maxFutureSkewMs) {
		throw new Error("CONTROL_PLANE_QUOTA_INCOMPATIBLE: measurement timestamp is in the future");
	}
	if (expected.nowMs - capturedMs > maxAgeMs) {
		throw new Error(`CONTROL_PLANE_QUOTA_STALE: measurement older than ${maxAgeMs}ms`);
	}
	return {
		schemaVersion: 1,
		ok: true,
		requestId: expected.requestId,
		experimentRunId: expected.experimentRunId,
		executorHarness: expected.executorHarness,
		quotaHarness: expected.quotaHarness,
		account: expected.account,
		capturedAt,
		provenance: {
			source: raw.provenance.source,
			sourceId: raw.provenance.sourceId,
			transport: P053_CONTROL_PLANE_TRANSPORT,
			respondedAt: raw.provenance.respondedAt,
		},
		snapshot,
	};
}

export function atomicWriteJson(dir: string, fileName: string, payload: unknown): string {
	mkdirSync(dir, { recursive: true });
	const finalPath = join(dir, fileName);
	const tmpPath = join(dir, `.${fileName}.${process.pid}.${randomUUID()}.tmp`);
	writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, "utf8");
	renameSync(tmpPath, finalPath);
	return finalPath;
}

export interface P053ControlPlaneQuotaReaderOptions {
	dir: string;
	experimentRunId: string;
	executorHarness: P053ExecutorHarness;
	quotaHarness: P053QuotaHarness;
	account: string;
	timeoutMs?: number;
	maxMeasurementAgeMs?: number;
	maxFutureSkewMs?: number;
	pollIntervalMs?: number;
	nowFn?: () => number;
	requestIdFactory?: () => string;
}

export interface P053ControlPlaneQuotaReader {
	readMeasurement(): Promise<P053ControlPlaneQuotaMeasurement>;
	readSnapshot(): Promise<QuotaSnapshot>;
}

/** Cockpit-side client. It transports only non-secret requests over the run's private filesystem. */
export function createControlPlaneQuotaReader(
	options: P053ControlPlaneQuotaReaderOptions,
): P053ControlPlaneQuotaReader {
	const nowFn = options.nowFn ?? Date.now;
	const requestsDir = join(options.dir, "requests");
	const responsesDir = join(options.dir, "responses");
	const timeoutMs = options.timeoutMs ?? 15_000;
	const pollIntervalMs = options.pollIntervalMs ?? 20;
	const maxMeasurementAgeMs = options.maxMeasurementAgeMs ?? 30_000;
	const maxFutureSkewMs = options.maxFutureSkewMs ?? 5_000;

	async function readMeasurement(): Promise<P053ControlPlaneQuotaMeasurement> {
		if (!options.dir || !options.experimentRunId || !options.account) {
			throw new Error("CONTROL_PLANE_QUOTA_CONFIG_INVALID: missing run/account binding");
		}
		const requestId = (options.requestIdFactory ?? randomUUID)();
		if (!/^[a-zA-Z0-9-]{8,80}$/.test(requestId)) {
			throw new Error("CONTROL_PLANE_QUOTA_CONFIG_INVALID: unsafe requestId");
		}
		mkdirSync(requestsDir, { recursive: true });
		mkdirSync(responsesDir, { recursive: true });
		const requestedAtMs = nowFn();
		const request: P053ControlPlaneQuotaRequest = {
			schemaVersion: 1,
			requestId,
			experimentRunId: options.experimentRunId,
			executorHarness: options.executorHarness,
			quotaHarness: options.quotaHarness,
			account: options.account,
			requestedAt: new Date(requestedAtMs).toISOString(),
		};
		const requestPath = atomicWriteJson(requestsDir, `${requestId}.json`, request);
		const responsePath = join(responsesDir, `${requestId}.json`);
		const deadline = requestedAtMs + timeoutMs;
		try {
			for (;;) {
				if (existsSync(responsePath)) {
					let raw: unknown;
					try {
						raw = JSON.parse(readFileSync(responsePath, "utf8"));
					} catch {
						throw new Error("CONTROL_PLANE_QUOTA_INVALID_RESPONSE: unreadable JSON");
					}
					if (isRecord(raw) && raw.ok === false && raw.requestId === requestId) {
						const reason = typeof raw.error === "string" ? raw.error.slice(0, 160) : "unspecified";
						throw new Error(`CONTROL_PLANE_QUOTA_REJECTED: ${reason}`);
					}
					return validateControlPlaneQuotaMeasurement(raw, {
						requestId,
						experimentRunId: options.experimentRunId,
						executorHarness: options.executorHarness,
						quotaHarness: options.quotaHarness,
						account: options.account,
						requestedAtMs,
						nowMs: nowFn(),
						maxMeasurementAgeMs,
						maxFutureSkewMs,
					});
				}
				if (nowFn() >= deadline) {
					throw new Error(`CONTROL_PLANE_QUOTA_TIMEOUT: no measurement after ${timeoutMs}ms`);
				}
				await delay(pollIntervalMs);
			}
		} finally {
			rmSync(requestPath, { force: true });
			rmSync(responsePath, { force: true });
		}
	}
	return {
		readMeasurement,
		readSnapshot: async () => (await readMeasurement()).snapshot,
	};
}

/** Convenience wrapper matching `RealStockExecutorConfig.quotaReader`. */
export function createControlPlaneQuotaSnapshotReader(
	options: P053ControlPlaneQuotaReaderOptions,
): () => Promise<QuotaSnapshot> {
	const reader = createControlPlaneQuotaReader(options);
	return () => reader.readSnapshot();
}
