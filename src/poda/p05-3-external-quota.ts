import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { codexQuotaSource } from "../quota.js";
import type { QuotaSnapshot } from "../types.js";
import { createCommandCodeQuotaReaderForP051 } from "./p05-1-continuity-pilot.js";
import {
	cloneSanitizedQuotaSnapshot,
	P053_CONTROL_PLANE_TRANSPORT,
	P053_QUOTA_HARNESS_EXECUTOR,
	P053_QUOTA_PROVENANCE_SOURCES,
	atomicWriteJson,
	isRecord,
	type P053ControlPlaneQuotaErrorResponse,
	type P053ControlPlaneQuotaMeasurement,
	type P053QuotaHarness,
} from "./p05-3-control-plane.js";

export interface P053ControlPlaneQuotaResponderOptions {
	dir: string;
	experimentRunId: string;
	accounts: Partial<Record<P053QuotaHarness, string>>;
	sources?: Partial<Record<P053QuotaHarness, () => Promise<QuotaSnapshot>>>;
	homeDir?: string;
	pollIntervalMs?: number;
	maxMeasurementAgeMs?: number;
	maxFutureSkewMs?: number;
	nowFn?: () => number;
	auditLogPath?: string;
}

export interface P053ControlPlaneQuotaResponder {
	pollOnce(): Promise<number>;
	start(): () => void;
	readonly auditLog: readonly P053ControlPlaneQuotaMeasurement[];
	readonly rejectedRequests: readonly { requestId: string | null; reason: string }[];
}

/** External control plane only: reads real credentials/providers outside the cockpit and serves fresh snapshots. */
export function createExternalControlPlaneQuotaResponder(
	options: P053ControlPlaneQuotaResponderOptions,
): P053ControlPlaneQuotaResponder {
	const nowFn = options.nowFn ?? Date.now;
	const requestsDir = join(options.dir, "requests");
	const responsesDir = join(options.dir, "responses");
	const maxAgeMs = options.maxMeasurementAgeMs ?? 30_000;
	const maxFutureSkewMs = options.maxFutureSkewMs ?? 5_000;
	const defaultCommandCode = options.homeDir
		? createCommandCodeQuotaReaderForP051(options.homeDir)
		: createCommandCodeQuotaReaderForP051();
	const sources: Record<P053QuotaHarness, () => Promise<QuotaSnapshot>> = {
		commandcode: options.sources?.commandcode ?? defaultCommandCode,
		codex: options.sources?.codex ?? (() => codexQuotaSource.read()),
	};
	const auditLog: P053ControlPlaneQuotaMeasurement[] = [];
	const rejectedRequests: Array<{ requestId: string | null; reason: string }> = [];
	mkdirSync(requestsDir, { recursive: true });
	mkdirSync(responsesDir, { recursive: true });

	const reject = (requestId: string | null, reason: string, requestPath: string) => {
		if (requestId && /^[a-zA-Z0-9-]{8,80}$/.test(requestId)) {
			atomicWriteJson(responsesDir, `${requestId}.json`, {
				schemaVersion: 1,
				ok: false,
				requestId,
				error: reason,
			} satisfies P053ControlPlaneQuotaErrorResponse);
		}
		rejectedRequests.push({ requestId, reason });
		rmSync(requestPath, { force: true });
	};

	async function pollOnce(): Promise<number> {
		if (!existsSync(requestsDir)) return 0;
		const files = readdirSync(requestsDir).filter((f) => f.endsWith(".json")).sort();
		let handled = 0;
		for (const file of files) {
			const requestPath = join(requestsDir, file);
			let reqRaw: unknown;
			try {
				reqRaw = JSON.parse(readFileSync(requestPath, "utf8"));
			} catch {
				rmSync(requestPath, { force: true });
				rejectedRequests.push({ requestId: null, reason: "unreadable request" });
				handled += 1;
				continue;
			}
			const requestId =
				isRecord(reqRaw) && typeof reqRaw.requestId === "string" && /^[a-zA-Z0-9-]{8,80}$/.test(reqRaw.requestId)
					? reqRaw.requestId
					: null;
			if (!isRecord(reqRaw) || reqRaw.schemaVersion !== 1 || !requestId) {
				reject(requestId, "REQUEST_SCHEMA_INVALID", requestPath);
				handled += 1;
				continue;
			}
			const quotaHarness = reqRaw.quotaHarness;
			const executorHarness = reqRaw.executorHarness;
			if (quotaHarness !== "commandcode" && quotaHarness !== "codex") {
				reject(requestId, "REQUEST_QUOTA_HARNESS_INVALID", requestPath);
				handled += 1;
				continue;
			}
			if (reqRaw.experimentRunId !== options.experimentRunId) {
				reject(requestId, "REQUEST_RUN_MISMATCH", requestPath);
				handled += 1;
				continue;
			}
			if (executorHarness !== "pi" && executorHarness !== "codex") {
				reject(requestId, "REQUEST_EXECUTOR_INVALID", requestPath);
				handled += 1;
				continue;
			}
			if (executorHarness !== P053_QUOTA_HARNESS_EXECUTOR[quotaHarness]) {
				reject(requestId, "REQUEST_EXECUTOR_MISMATCH", requestPath);
				handled += 1;
				continue;
			}
			const authorizedAccount = options.accounts[quotaHarness];
			if (!authorizedAccount || reqRaw.account !== authorizedAccount) {
				reject(requestId, "REQUEST_ACCOUNT_MISMATCH", requestPath);
				handled += 1;
				continue;
			}
			let snapshotRaw: unknown;
			try {
				snapshotRaw = await sources[quotaHarness]();
			} catch {
				reject(requestId, "QUOTA_SOURCE_ERROR", requestPath);
				handled += 1;
				continue;
			}
			let sanitized: QuotaSnapshot;
			try {
				sanitized = cloneSanitizedQuotaSnapshot(snapshotRaw);
			} catch {
				reject(requestId, "QUOTA_SNAPSHOT_UNSANITIZABLE", requestPath);
				handled += 1;
				continue;
			}
			const nowMs = nowFn();
			const capturedMs = Date.parse(sanitized.capturedAt);
			if (
				sanitized.stale ||
				sanitized.unknownReason !== null ||
				sanitized.harness !== quotaHarness ||
				!Number.isFinite(capturedMs) ||
				nowMs - capturedMs > maxAgeMs ||
				capturedMs - nowMs > maxFutureSkewMs
			) {
				reject(requestId, "MEASUREMENT_STALE_OR_UNAVAILABLE", requestPath);
				handled += 1;
				continue;
			}
			const measurement: P053ControlPlaneQuotaMeasurement = {
				schemaVersion: 1,
				ok: true,
				requestId,
				experimentRunId: options.experimentRunId,
				executorHarness,
				quotaHarness,
				account: authorizedAccount,
				capturedAt: sanitized.capturedAt,
				provenance: {
					source: P053_QUOTA_PROVENANCE_SOURCES[quotaHarness],
					sourceId: sanitized.source,
					transport: P053_CONTROL_PLANE_TRANSPORT,
					respondedAt: new Date(nowMs).toISOString(),
				},
				snapshot: sanitized,
			};
			atomicWriteJson(responsesDir, `${requestId}.json`, measurement);
			auditLog.push(measurement);
			if (options.auditLogPath) {
				appendFileSync(options.auditLogPath, `${JSON.stringify(measurement)}\n`, "utf8");
			}
			rmSync(requestPath, { force: true });
			handled += 1;
		}
		return handled;
	}

	let busy = false;
	let lastPollError: string | null = null;
	return {
		pollOnce,
		start: () => {
			const timer = setInterval(() => {
				if (busy) return;
				busy = true;
				void pollOnce()
					.catch((err: unknown) => {
						lastPollError = err instanceof Error ? err.message : String(err);
					})
					.finally(() => {
						busy = false;
					});
			}, options.pollIntervalMs ?? 20);
			timer.unref?.();
			return () => clearInterval(timer);
		},
		get auditLog() {
			return auditLog;
		},
		get rejectedRequests() {
			return rejectedRequests;
		},
	};
}

/** Real sources run exclusively in the external control-plane process; the cockpit never imports this module. */
