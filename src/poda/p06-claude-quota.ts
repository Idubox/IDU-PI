/**
 * P06-CLAUDE external quota control-plane extension.
 *
 * Reuses the existing P05.3 filesystem IPC transport and sanitized snapshot shape.
 * It NEVER invokes `claude -p "/usage"`: that command is not assumed to be
 * non-generative. A measurement is accepted only when an external responder
 * supplies a verified non-generative source attestation and the measurement is
 * freshly bound to run, arm, turn, provider, account and subscription.
 *
 * If no verified non-generative source is configured, every read fails closed.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { QuotaSnapshot } from "../types.js";
import { atomicWriteJson, cloneSanitizedQuotaSnapshot, isRecord } from "./p05-3-control-plane.js";

export const P06_CLAUDE_QUOTA_TRANSPORT = "control_plane_file_ipc" as const;
export const P06_CLAUDE_QUOTA_PROVIDER = "anthropic" as const;
export const P06_CLAUDE_QUOTA_HARNESS = "claude" as const;

export type P06ClaudeQuotaPhase = "preflight" | "pre_turn" | "post_turn" | "post_mission";

export interface P06ClaudeQuotaRequest {
	schemaVersion: 1;
	requestId: string;
	experimentRunId: string;
	arm: "traditional" | "poda";
	turnNumber: number;
	quotaHarness: "claude";
	executorHarness: "claude";
	provider: "anthropic";
	accountLabel: string;
	subscriptionLabel: string;
	phase: P06ClaudeQuotaPhase;
	requestedAt: string;
}

export interface P06ClaudeNonGenerativeQuotaSource {
	provenance: {
		verified: true;
		mechanism: string;
		evidenceRef: string;
	};
	read(): Promise<QuotaSnapshot>;
}

export interface P06ClaudeQuotaMeasurement {
	schemaVersion: 1;
	ok: true;
	requestId: string;
	experimentRunId: string;
	arm: "traditional" | "poda";
	turnNumber: number;
	quotaHarness: "claude";
	executorHarness: "claude";
	provider: "anthropic";
	accountLabel: string;
	subscriptionLabel: string;
	phase: P06ClaudeQuotaPhase;
	capturedAt: string;
	provenance: {
		source: string;
		sourceId: string;
		transport: typeof P06_CLAUDE_QUOTA_TRANSPORT;
		respondedAt: string;
		nonGenerative: {
			verified: true;
			mechanism: string;
			evidenceRef: string;
		};
	};
	snapshot: QuotaSnapshot;
}

export interface P06ClaudeQuotaErrorResponse {
	schemaVersion: 1;
	ok: false;
	requestId: string;
	error: string;
}

export interface P06ClaudeQuotaResponderOptions {
	dir: string;
	experimentRunId: string;
	accountLabel: string;
	subscriptionLabel: string;
	/** Missing source means LIVE quota remains blocked and every request fails closed. */
	source?: P06ClaudeNonGenerativeQuotaSource;
	nowFn?: () => number;
	maxMeasurementAgeMs?: number;
	maxFutureSkewMs?: number;
	auditLogPath?: string;
}

export interface P06ClaudeQuotaResponder {
	pollOnce(): Promise<number>;
	readonly auditLog: readonly P06ClaudeQuotaMeasurement[];
	readonly rejectedRequests: readonly { requestId: string | null; reason: string }[];
}

const MAX_STRING = 256;
const MAX_SNAPSHOT_BYTES = 16_384;
const SAFE_ID = /^[a-zA-Z0-9-]{8,80}$/;

function assertString(v: unknown, label: string): string {
	if (typeof v !== "string" || !v.trim() || v.length > MAX_STRING) {
		throw new Error(`CLAUDE_QUOTA_INVALID_FIELD:${label}`);
	}
	return v;
}

function validateMeasurement(
	raw: unknown,
	expected: {
		requestId: string;
		experimentRunId: string;
		arm: "traditional" | "poda";
		turnNumber: number;
		accountLabel: string;
		subscriptionLabel: string;
		phase: P06ClaudeQuotaPhase;
		requestedAtMs: number;
		nowMs: number;
		maxMeasurementAgeMs: number;
		maxFutureSkewMs: number;
	},
): P06ClaudeQuotaMeasurement {
	if (!isRecord(raw)) throw new Error("CLAUDE_QUOTA_INVALID_RESPONSE:not_object");
	if (raw.ok === false && raw.requestId === expected.requestId) {
		throw new Error(`CLAUDE_QUOTA_REJECTED:${typeof raw.error === "string" ? raw.error.slice(0, 160) : "unspecified"}`);
	}
	if (raw.schemaVersion !== 1 || raw.ok !== true || raw.requestId !== expected.requestId) {
		throw new Error("CLAUDE_QUOTA_INVALID_RESPONSE:identity");
	}
	const checks: Array<[unknown, unknown, string]> = [
		[raw.experimentRunId, expected.experimentRunId, "experimentRunId"],
		[raw.arm, expected.arm, "arm"],
		[raw.turnNumber, expected.turnNumber, "turnNumber"],
		[raw.phase, expected.phase, "phase"],
		[raw.quotaHarness, P06_CLAUDE_QUOTA_HARNESS, "quotaHarness"],
		[raw.executorHarness, P06_CLAUDE_QUOTA_HARNESS, "executorHarness"],
		[raw.provider, P06_CLAUDE_QUOTA_PROVIDER, "provider"],
		[raw.accountLabel, expected.accountLabel, "accountLabel"],
		[raw.subscriptionLabel, expected.subscriptionLabel, "subscriptionLabel"],
	];
	for (const [actual, wanted, label] of checks) {
		if (actual !== wanted) throw new Error(`CLAUDE_QUOTA_BINDING_MISMATCH:${label}`);
	}
	const capturedAt = assertString(raw.capturedAt, "capturedAt");
	const capturedMs = Date.parse(capturedAt);
	if (!Number.isFinite(capturedMs)) throw new Error("CLAUDE_QUOTA_INVALID_FIELD:capturedAt");
	if (expected.nowMs - capturedMs > expected.maxMeasurementAgeMs) throw new Error("CLAUDE_QUOTA_STALE:capturedAt");
	if (capturedMs - expected.nowMs > expected.maxFutureSkewMs) throw new Error("CLAUDE_QUOTA_FUTURE_SKEW:capturedAt");
	if (!isRecord(raw.provenance)) throw new Error("CLAUDE_QUOTA_INVALID_RESPONSE:provenance");
	if (raw.provenance.transport !== P06_CLAUDE_QUOTA_TRANSPORT) throw new Error("CLAUDE_QUOTA_INVALID_TRANSPORT");
	const source = assertString(raw.provenance.source, "provenance.source");
	const sourceId = assertString(raw.provenance.sourceId, "provenance.sourceId");
	const respondedAt = assertString(raw.provenance.respondedAt, "provenance.respondedAt");
	const ng = raw.provenance.nonGenerative;
	if (!isRecord(ng) || ng.verified !== true) throw new Error("CLAUDE_QUOTA_NON_GENERATIVE_SOURCE_NOT_VERIFIED");
	const mechanism = assertString(ng.mechanism, "nonGenerative.mechanism");
	const evidenceRef = assertString(ng.evidenceRef, "nonGenerative.evidenceRef");
	const snapshot = cloneSanitizedQuotaSnapshot(raw.snapshot);
	if (snapshot.harness !== P06_CLAUDE_QUOTA_HARNESS) throw new Error("CLAUDE_QUOTA_SNAPSHOT_HARNESS_MISMATCH");
	if (snapshot.stale) throw new Error("CLAUDE_QUOTA_SNAPSHOT_STALE");
	if (snapshot.unknownReason !== null) throw new Error("CLAUDE_QUOTA_SNAPSHOT_UNKNOWN");
	return {
		schemaVersion: 1,
		ok: true,
		requestId: expected.requestId,
		experimentRunId: expected.experimentRunId,
		arm: expected.arm,
		turnNumber: expected.turnNumber,
		quotaHarness: P06_CLAUDE_QUOTA_HARNESS,
		executorHarness: P06_CLAUDE_QUOTA_HARNESS,
		provider: P06_CLAUDE_QUOTA_PROVIDER,
		accountLabel: expected.accountLabel,
		subscriptionLabel: expected.subscriptionLabel,
		phase: expected.phase,
		capturedAt,
		provenance: {
			source,
			sourceId,
			transport: P06_CLAUDE_QUOTA_TRANSPORT,
			respondedAt,
			nonGenerative: { verified: true, mechanism, evidenceRef },
		},
		snapshot,
	};
}

export function createP06ClaudeExternalQuotaResponder(
	options: P06ClaudeQuotaResponderOptions,
): P06ClaudeQuotaResponder {
	const nowFn = options.nowFn ?? Date.now;
	const requestsDir = join(options.dir, "requests");
	const responsesDir = join(options.dir, "responses");
	const maxAgeMs = options.maxMeasurementAgeMs ?? 30_000;
	const maxFutureSkewMs = options.maxFutureSkewMs ?? 5_000;
	mkdirSync(requestsDir, { recursive: true });
	mkdirSync(responsesDir, { recursive: true });
	const auditLog: P06ClaudeQuotaMeasurement[] = [];
	const rejectedRequests: Array<{ requestId: string | null; reason: string }> = [];

	const reject = (requestId: string | null, reason: string, requestPath: string) => {
		if (requestId && SAFE_ID.test(requestId)) {
			atomicWriteJson(responsesDir, `${requestId}.json`, {
				schemaVersion: 1,
				ok: false,
				requestId,
				error: reason,
			} satisfies P06ClaudeQuotaErrorResponse);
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
			let raw: unknown;
			try {
				raw = JSON.parse(readFileSync(requestPath, "utf8"));
			} catch {
				reject(null, "REQUEST_UNREADABLE", requestPath);
				handled += 1;
				continue;
			}
			const requestId =
				isRecord(raw) && typeof raw.requestId === "string" && SAFE_ID.test(raw.requestId) ? raw.requestId : null;
			if (!isRecord(raw) || raw.schemaVersion !== 1 || !requestId) {
				reject(requestId, "REQUEST_SCHEMA_INVALID", requestPath);
				handled += 1;
				continue;
			}
			if (!options.source || options.source.provenance?.verified !== true) {
				reject(requestId, "CLAUDE_QUOTA_SOURCE_NOT_VERIFIED", requestPath);
				handled += 1;
				continue;
			}
			if (
				typeof options.source.provenance.mechanism !== "string" ||
				!options.source.provenance.mechanism.trim() ||
				typeof options.source.provenance.evidenceRef !== "string" ||
				!options.source.provenance.evidenceRef.trim()
			) {
				reject(requestId, "CLAUDE_QUOTA_SOURCE_ATTESTATION_INCOMPLETE", requestPath);
				handled += 1;
				continue;
			}
			if (raw.experimentRunId !== options.experimentRunId) {
				reject(requestId, "REQUEST_RUN_MISMATCH", requestPath);
				handled += 1;
				continue;
			}
			if (raw.arm !== "traditional" && raw.arm !== "poda") {
				reject(requestId, "REQUEST_ARM_INVALID", requestPath);
				handled += 1;
				continue;
			}
			if (!Number.isInteger(raw.turnNumber) || (raw.turnNumber as number) < 0 || (raw.turnNumber as number) > 3) {
				reject(requestId, "REQUEST_TURN_INVALID", requestPath);
				handled += 1;
				continue;
			}
			if (raw.quotaHarness !== "claude" || raw.executorHarness !== "claude" || raw.provider !== "anthropic") {
				reject(requestId, "REQUEST_HARNESS_OR_PROVIDER_MISMATCH", requestPath);
				handled += 1;
				continue;
			}
			if (
				raw.accountLabel !== options.accountLabel ||
				raw.subscriptionLabel !== options.subscriptionLabel
			) {
				reject(requestId, "REQUEST_ACCOUNT_OR_SUBSCRIPTION_MISMATCH", requestPath);
				handled += 1;
				continue;
			}
			const phases: P06ClaudeQuotaPhase[] = ["preflight", "pre_turn", "post_turn", "post_mission"];
			if (typeof raw.phase !== "string" || !phases.includes(raw.phase as P06ClaudeQuotaPhase)) {
				reject(requestId, "REQUEST_PHASE_INVALID", requestPath);
				handled += 1;
				continue;
			}
			let snapshotRaw: unknown;
			try {
				snapshotRaw = await options.source.read();
			} catch {
				reject(requestId, "CLAUDE_QUOTA_SOURCE_ERROR", requestPath);
				handled += 1;
				continue;
			}
			let snapshot: QuotaSnapshot;
			try {
				snapshot = cloneSanitizedQuotaSnapshot(snapshotRaw);
			} catch {
				reject(requestId, "CLAUDE_QUOTA_SNAPSHOT_UNSANITIZABLE", requestPath);
				handled += 1;
				continue;
			}
			const nowMs = nowFn();
			const capturedMs = Date.parse(snapshot.capturedAt);
			if (
				snapshot.harness !== P06_CLAUDE_QUOTA_HARNESS ||
				snapshot.stale ||
				snapshot.unknownReason !== null ||
				(snapshot.billingModel !== "plan" && snapshot.billingModel !== "subscription") ||
				!Number.isFinite(capturedMs) ||
				nowMs - capturedMs > maxAgeMs ||
				capturedMs - nowMs > maxFutureSkewMs
			) {
				reject(requestId, "CLAUDE_QUOTA_MEASUREMENT_STALE_OR_UNAVAILABLE", requestPath);
				handled += 1;
				continue;
			}
			const measurement: P06ClaudeQuotaMeasurement = {
				schemaVersion: 1,
				ok: true,
				requestId,
				experimentRunId: options.experimentRunId,
				arm: raw.arm,
				turnNumber: raw.turnNumber as number,
				quotaHarness: "claude",
				executorHarness: "claude",
				provider: "anthropic",
				accountLabel: options.accountLabel,
				subscriptionLabel: options.subscriptionLabel,
				phase: raw.phase as P06ClaudeQuotaPhase,
				capturedAt: snapshot.capturedAt,
				provenance: {
					source: `p06_external_claude_quota:${requestId}`,
					sourceId: snapshot.source,
					transport: P06_CLAUDE_QUOTA_TRANSPORT,
					respondedAt: new Date(nowMs).toISOString(),
					nonGenerative: {
						verified: true,
						mechanism: options.source.provenance.mechanism,
						evidenceRef: options.source.provenance.evidenceRef,
					},
				},
				snapshot,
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

	return {
		pollOnce,
		get auditLog() {
			return auditLog;
		},
		get rejectedRequests() {
			return rejectedRequests;
		},
	};
}

export interface P06ClaudeQuotaReaderOptions {
	dir: string;
	experimentRunId: string;
	arm: "traditional" | "poda";
	turnNumber: number;
	accountLabel: string;
	subscriptionLabel: string;
	phase: P06ClaudeQuotaPhase;
	timeoutMs?: number;
	maxMeasurementAgeMs?: number;
	maxFutureSkewMs?: number;
	pollIntervalMs?: number;
	nowFn?: () => number;
	requestIdFactory?: () => string;
}

export interface P06ClaudeQuotaReader {
	readMeasurement(): Promise<P06ClaudeQuotaMeasurement>;
	readSnapshot(): Promise<QuotaSnapshot>;
}

export function createP06ClaudeQuotaReader(options: P06ClaudeQuotaReaderOptions): P06ClaudeQuotaReader {
	const nowFn = options.nowFn ?? Date.now;
	const requestsDir = join(options.dir, "requests");
	const responsesDir = join(options.dir, "responses");
	const timeoutMs = options.timeoutMs ?? 15_000;
	const pollIntervalMs = options.pollIntervalMs ?? 20;
	const maxMeasurementAgeMs = options.maxMeasurementAgeMs ?? 30_000;
	const maxFutureSkewMs = options.maxFutureSkewMs ?? 5_000;

	async function readMeasurement(): Promise<P06ClaudeQuotaMeasurement> {
		if (!options.dir || !options.experimentRunId || !options.accountLabel || !options.subscriptionLabel) {
			throw new Error("CLAUDE_QUOTA_CONFIG_INVALID:missing binding");
		}
		if (!Number.isInteger(options.turnNumber) || options.turnNumber < 0 || options.turnNumber > 3) {
			throw new Error("CLAUDE_QUOTA_CONFIG_INVALID:turnNumber");
		}
		const requestId = (options.requestIdFactory ?? randomUUID)();
		if (!SAFE_ID.test(requestId)) throw new Error("CLAUDE_QUOTA_CONFIG_INVALID:requestId");
		mkdirSync(requestsDir, { recursive: true });
		mkdirSync(responsesDir, { recursive: true });
		const requestedAtMs = nowFn();
		const request: P06ClaudeQuotaRequest = {
			schemaVersion: 1,
			requestId,
			experimentRunId: options.experimentRunId,
			arm: options.arm,
			turnNumber: options.turnNumber,
			quotaHarness: "claude",
			executorHarness: "claude",
			provider: "anthropic",
			accountLabel: options.accountLabel,
			subscriptionLabel: options.subscriptionLabel,
			phase: options.phase,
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
						throw new Error("CLAUDE_QUOTA_INVALID_RESPONSE:unreadable_json");
					}
					return validateMeasurement(raw, {
						requestId,
						experimentRunId: options.experimentRunId,
						arm: options.arm,
						turnNumber: options.turnNumber,
						accountLabel: options.accountLabel,
						subscriptionLabel: options.subscriptionLabel,
						phase: options.phase,
						requestedAtMs,
						nowMs: nowFn(),
						maxMeasurementAgeMs,
						maxFutureSkewMs,
					});
				}
				if (nowFn() >= deadline) {
					throw new Error(`CLAUDE_QUOTA_TIMEOUT:no measurement after ${timeoutMs}ms`);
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

export interface P06ClaudeQuotaWindowPct {
	remaining5hPct: number | null;
	remainingWeeklyPct: number | null;
	meterId: string | null;
}

export function extractP06ClaudeQuotaWindowPct(snapshot: QuotaSnapshot): P06ClaudeQuotaWindowPct {
	const meters = Object.values(snapshot.meters ?? {});
	const meter = snapshot.meters?.plan ?? meters[0] ?? null;
	if (!meter) return { remaining5hPct: null, remainingWeeklyPct: null, meterId: null };
	const five = meter.windows?.["5h"]?.remainingPercent;
	const week = meter.windows?.week?.remainingPercent ?? meter.windows?.weekly?.remainingPercent;
	return {
		remaining5hPct: typeof five === "number" ? five : null,
		remainingWeeklyPct: typeof week === "number" ? week : null,
		meterId: meter.id,
	};
}

export function evaluateP06ClaudeQuotaMeasurement(
	measurement: P06ClaudeQuotaMeasurement | null,
	expected: {
		runId: string;
		arm: "traditional" | "poda";
		turnNumber: number;
		accountLabel: string;
		subscriptionLabel: string;
		phase: P06ClaudeQuotaPhase;
		nowMs?: number;
		maxAgeMs?: number;
	},
): { ok: boolean; failures: string[]; remaining5hPct: number | null; remainingWeeklyPct: number | null } {
	const failures: string[] = [];
	if (!measurement) {
		return { ok: false, failures: ["quota measurement missing"], remaining5hPct: null, remainingWeeklyPct: null };
	}
	const nowMs = expected.nowMs ?? Date.now();
	const maxAgeMs = expected.maxAgeMs ?? 30_000;
	const bindingChecks: Array<[unknown, unknown, string]> = [
		[measurement.experimentRunId, expected.runId, "runId"],
		[measurement.arm, expected.arm, "arm"],
		[measurement.turnNumber, expected.turnNumber, "turnNumber"],
		[measurement.accountLabel, expected.accountLabel, "accountLabel"],
		[measurement.subscriptionLabel, expected.subscriptionLabel, "subscriptionLabel"],
		[measurement.phase, expected.phase, "phase"],
		[measurement.provider, P06_CLAUDE_QUOTA_PROVIDER, "provider"],
	];
	for (const [actual, wanted, label] of bindingChecks) {
		if (actual !== wanted) failures.push(`binding.${label}`);
	}
	if (measurement.provenance?.transport !== P06_CLAUDE_QUOTA_TRANSPORT) failures.push("transport");
	if (measurement.provenance?.nonGenerative?.verified !== true) failures.push("nonGenerativeSourceUnverified");
	const capturedMs = Date.parse(measurement.capturedAt);
	if (!Number.isFinite(capturedMs)) failures.push("capturedAtInvalid");
	else if (nowMs - capturedMs > maxAgeMs) failures.push("measurementStale");
	else if (capturedMs - nowMs > 5_000) failures.push("measurementFutureSkew");
	if (measurement.snapshot?.stale) failures.push("snapshotStale");
	if (measurement.snapshot?.unknownReason !== null) failures.push("snapshotUnknown");
	const { remaining5hPct, remainingWeeklyPct } = extractP06ClaudeQuotaWindowPct(measurement.snapshot);
	if (typeof remaining5hPct !== "number") failures.push("remaining5hUnknown");
	if (typeof remainingWeeklyPct !== "number") failures.push("remainingWeeklyUnknown");
	return { ok: failures.length === 0, failures, remaining5hPct, remainingWeeklyPct };
}

export function evaluateP06ClaudePreventiveQuotaGate(params: {
	remaining5hPct: number;
	remainingWeeklyPct: number;
	providerUsedShortPp: number;
	providerUsedWeeklyPp: number;
	max5hPp: number;
	maxWeeklyPp: number;
	reserve5hPct: number;
	reserveWeeklyPct: number;
}): { allowed: boolean; failures: string[]; preventiveOnly: true } {
	const failures: string[] = [];
	const allowance5h = Math.max(0, params.max5hPp - params.providerUsedShortPp);
	const allowanceWeekly = Math.max(0, params.maxWeeklyPp - params.providerUsedWeeklyPp);
	if (params.remaining5hPct - allowance5h < params.reserve5hPct) failures.push("shortWindowReserveInsufficient");
	if (params.remainingWeeklyPct - allowanceWeekly < params.reserveWeeklyPct) failures.push("weeklyReserveInsufficient");
	if (params.providerUsedShortPp >= params.max5hPp) failures.push("shortWindowBlockCapReached");
	if (params.providerUsedWeeklyPp >= params.maxWeeklyPp) failures.push("weeklyBlockCapReached");
	return { allowed: failures.length === 0, failures, preventiveOnly: true };
}

export function evaluateP06ClaudePostTurnQuota(params: {
	before: P06ClaudeQuotaMeasurement;
	after: P06ClaudeQuotaMeasurement;
	providerPriorUsedShortPp: number;
	providerPriorUsedWeeklyPp: number;
	max5hPp: number;
	maxWeeklyPp: number;
}): {
	status: "within_cap" | "cap_exceeded_stop_further_turns" | "unknown_stop_further_turns";
	deltaShortPp: number | null;
	deltaWeeklyPp: number | null;
	billedRequestsCannotBeUndone: true;
	failures: string[];
} {
	const before = extractP06ClaudeQuotaWindowPct(params.before.snapshot);
	const after = extractP06ClaudeQuotaWindowPct(params.after.snapshot);
	const failures: string[] = [];
	if (params.before.experimentRunId !== params.after.experimentRunId) failures.push("runBindingMismatch");
	if (params.before.arm !== params.after.arm) failures.push("armBindingMismatch");
	if (params.after.turnNumber < params.before.turnNumber) failures.push("turnOrderMismatch");
	if (
		typeof before.remaining5hPct !== "number" ||
		typeof before.remainingWeeklyPct !== "number" ||
		typeof after.remaining5hPct !== "number" ||
		typeof after.remainingWeeklyPct !== "number"
	) {
		return {
			status: "unknown_stop_further_turns",
			deltaShortPp: null,
			deltaWeeklyPp: null,
			billedRequestsCannotBeUndone: true,
			failures: [...failures, "windowUnknown"],
		};
	}
	const deltaShort = Math.round((before.remaining5hPct - after.remaining5hPct) * 100) / 100;
	const deltaWeekly = Math.round((before.remainingWeeklyPct - after.remainingWeeklyPct) * 100) / 100;
	if (deltaShort < 0 || deltaWeekly < 0) {
		return {
			status: "unknown_stop_further_turns",
			deltaShortPp: null,
			deltaWeeklyPp: null,
			billedRequestsCannotBeUndone: true,
			failures: [...failures, "windowResetOrNonMonotonicDelta"],
		};
	}
	const totalShort = Math.round((params.providerPriorUsedShortPp + deltaShort) * 100) / 100;
	const totalWeekly = Math.round((params.providerPriorUsedWeeklyPp + deltaWeekly) * 100) / 100;
	if (totalShort > params.max5hPp) failures.push("postTurnShortWindowCapExceeded");
	if (totalWeekly > params.maxWeeklyPp) failures.push("postTurnWeeklyCapExceeded");
	return {
		status: failures.length > 0 ? "cap_exceeded_stop_further_turns" : "within_cap",
		deltaShortPp: deltaShort,
		deltaWeeklyPp: deltaWeekly,
		billedRequestsCannotBeUndone: true,
		failures,
	};
}
