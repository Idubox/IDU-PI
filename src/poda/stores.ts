/**
 * PODA P00 — Hardened persistent storage for conversational and operational planes.
 *
 * Security & durability honesty:
 * 1. Checksums detect accidental corruption and truncated/torn writes ONLY —
 *    they are NOT a tamper-proof storage guarantee against a process with local
 *    filesystem write privileges.
 * 2. Data-policy scrubbing protects ALL sensitive tiers BEFORE writing to disk:
 *    - `D3` (secrets/credentials): NEVER persisted verbatim.
 *    - `D2` (sensitive/restricted): hashed/redacted by default (`hash_only`), never
 *      stored in plaintext unless explicitly downgraded by an audited policy.
 *    - `D1` (internal/confidential): credentials, emails, local user paths, and
 *      token patterns are redacted and text is tightly bounded (`<= 240` chars).
 * 3. Concurrency safety: advisory lockfile verifies whether the owner PID is still
 *    alive before any stale-lock reclaim (never breaks an active owner's lock) and
 *    uses atomic rename-before-unlink during dead-owner reclaim.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	openSync,
	closeSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { canonicalizeJson, sha256Hex } from "../capability-catalog.js";
import type { DataClass } from "../routing-advisor.js";
import type {
	PodaConversationTurn,
	PodaOperationalState,
	PodaSessionIdentity,
	SessionLockStatus,
	SessionRetentionPolicy,
	SessionRetentionReport,
} from "./types.js";
import type {
	ShadowDeviationRecord,
	ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";

const SECRET_PATTERNS: readonly RegExp[] = [
	/\bsk-[A-Za-z0-9_-]{10,}\b/g,
	/\bghp_[A-Za-z0-9]{16,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bAIza[0-9A-Za-z_-]{20,}\b/g,
	/\bBearer\s+[A-Za-z0-9._-]{10,}\b/gi,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g,
	/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
	/\b(?:password|passwd|secret|api_key|apikey|token)\s*[:=]\s*["']?[^\s"']{6,}["']?/gi,
];

const PII_AND_PRIVATE_PATTERNS: readonly RegExp[] = [
	/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
	/(?:[A-Za-z]:\\Users\\[^\\\s"']+|\/(?:Users|home)\/[^/\s"']+)/g,
];

/**
 * Applies data-policy scrubbing BEFORE persisting any text to conversational or
 * operational stores:
 * - `D3`: NEVER persisted verbatim.
 * - `D2`: hash-only digest by default (never stores restricted prose in plaintext).
 * - `D1`: strips secrets, emails, and user-home paths and bounds excerpt to `<= 240` chars.
 * - `D0`: strips accidental secret patterns and bounds excerpt.
 */
export function scrubTextForPersistence(
	text: string,
	dataClass: DataClass,
	maxChars = 600,
): { scrubbed: string; redactedCount: number } {
	if (dataClass === "D3") {
		return {
			scrubbed: "[REDACTED_D3_POLICY: secrets/credentials are never persisted verbatim]",
			redactedCount: 1,
		};
	}
	if (dataClass === "D2") {
		const digest = sha256Hex(text).slice(0, 12);
		return {
			scrubbed: `[REDACTED_D2_POLICY sha256=${digest} len=${text.length}]`,
			redactedCount: 1,
		};
	}
	let out = text;
	let redactedCount = 0;
	for (const re of SECRET_PATTERNS) {
		out = out.replace(re, () => {
			redactedCount += 1;
			return "[REDACTED_SECRET]";
		});
	}
	if (dataClass === "D1") {
		for (const re of PII_AND_PRIVATE_PATTERNS) {
			out = out.replace(re, () => {
				redactedCount += 1;
				return "[REDACTED_PRIVATE]";
			});
		}
	}
	const effectiveCap = dataClass === "D1" ? Math.min(maxChars, 240) : maxChars;
	const compact = out.replace(/\s+/g, " ").trim();
	const truncated =
		compact.length > effectiveCap ? `${compact.slice(0, effectiveCap - 3)}...` : compact;
	return { scrubbed: truncated, redactedCount };
}

export function computeSessionIdentityFingerprint(
	identity: Omit<PodaSessionIdentity, "fingerprintSha256">,
): string {
	return sha256Hex(canonicalizeJson(identity));
}

export function buildSessionIdentity(
	fields: Omit<PodaSessionIdentity, "fingerprintSha256">,
): PodaSessionIdentity {
	return {
		...fields,
		fingerprintSha256: computeSessionIdentityFingerprint(fields),
	};
}

export interface CheckedJsonlEnvelope<T> {
	seq: number;
	sha256: string;
	payload: T;
}

export interface CheckedJsonlReadResult<T> {
	records: T[];
	recoveredSkippedLines: number;
	integrityErrors: string[];
}

function lineHash(seq: number, payload: unknown): string {
	return createHash("sha256")
		.update(`${seq}:${canonicalizeJson(payload)}`, "utf8")
		.digest("hex");
}

function sanitizeId(raw: string): string {
	const clean = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
	return clean || "default";
}

export function getConversationLogPath(stateRootDir: string, conversationId: string): string {
	return join(stateRootDir, "conversations", `${sanitizeId(conversationId)}.jsonl`);
}

export function getOperationalStatePath(stateRootDir: string, conversationId: string): string {
	return join(stateRootDir, "operational", `${sanitizeId(conversationId)}.state.json`);
}

export function getExperimentalStorePath(stateRootDir: string): string {
	return join(stateRootDir, "experimental", "experiences.jsonl");
}

export function getShadowRecommendationStorePath(stateRootDir: string): string {
	return join(stateRootDir, "experimental", "shadow-recommendations.jsonl");
}

export function appendShadowRecommendationRecord(
	stateRootDir: string,
	record: ShadowLearningRecommendationRecord,
): void {
	appendCheckedJsonl(getShadowRecommendationStorePath(stateRootDir), record);
}

export function readShadowRecommendationRecords(
	stateRootDir: string,
): CheckedJsonlReadResult<ShadowLearningRecommendationRecord> {
	return readCheckedJsonlWithRecovery<ShadowLearningRecommendationRecord>(
		getShadowRecommendationStorePath(stateRootDir),
	);
}

export function getShadowDeviationStorePath(stateRootDir: string): string {
	return join(stateRootDir, "experimental", "shadow-deviations.jsonl");
}

export function appendShadowDeviationRecord(
	stateRootDir: string,
	record: ShadowDeviationRecord,
): void {
	appendCheckedJsonl(getShadowDeviationStorePath(stateRootDir), record);
}

export function readShadowDeviationRecords(
	stateRootDir: string,
): CheckedJsonlReadResult<ShadowDeviationRecord> {
	return readCheckedJsonlWithRecovery<ShadowDeviationRecord>(
		getShadowDeviationStorePath(stateRootDir),
	);
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		// EPERM means the process exists under another privilege level -> still alive!
		return code === "EPERM";
	}
}

/**
 * Advisory lockfile with PID-liveness check and atomic reclaim to prevent two
 * active processes from writing concurrently to the same conversation store.
 *
 * - A lock owned by a LIVE PID is NEVER reclaimed, even if its mtime exceeds `staleMs`.
 * - A lock owned by a confirmed DEAD PID is reclaimed atomically via rename-before-unlink
 *   so two concurrent reclaimers cannot unlink each other's newly created lock.
 */
export function withFileLock<T>(
	targetPath: string,
	fn: () => T,
	options?: {
		staleMs?: number;
		maxWaitAttempts?: number;
		isPidAliveFn?: (pid: number) => boolean;
	},
): T {
	const lockPath = `${targetPath}.lock`;
	mkdirSync(dirname(lockPath), { recursive: true });
	const staleMs = options?.staleMs ?? 30_000;
	const maxAttempts = options?.maxWaitAttempts ?? 25;
	const checkAlive = options?.isPidAliveFn ?? isProcessAlive;
	const ownerToken = randomUUID();

	let acquired = false;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		try {
			const fd = openSync(lockPath, "wx");
			try {
				writeFileSync(
					fd,
					JSON.stringify({ pid: process.pid, ownerToken, acquiredAt: Date.now() }),
					"utf8",
				);
			} finally {
				closeSync(fd);
			}
			acquired = true;
			break;
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw err;

			// Inspect existing lock owner before considering stale reclaim.
			try {
				const st = statSync(lockPath);
				let ownerPid: number | null = null;
				try {
					const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
					if (typeof parsed?.pid === "number") ownerPid = parsed.pid;
				} catch {
					// Partially written lockfile: only treat as stale after staleMs.
				}

				const ownerIsDead = ownerPid !== null && !checkAlive(ownerPid);
				const isCorruptAndStale = ownerPid === null && Date.now() - st.mtimeMs > staleMs;

				if (ownerIsDead || isCorruptAndStale) {
					const tombPath = `${lockPath}.reclaim.${process.pid}.${randomUUID().slice(0, 8)}`;
					try {
						renameSync(lockPath, tombPath);
						rmSync(tombPath, { force: true });
					} catch {
						// Another process reclaimed or removed it first; retry loop.
					}
					continue;
				}
			} catch {
				// Lock disappeared concurrently; retry immediately.
				continue;
			}
			// Owner is alive (or fresh): wait briefly without breaking active lock.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
		}
	}

	if (!acquired) {
		throw new Error(
			`Lock busy for "${targetPath}": an active process holds the lock (refused unsafe concurrent write after ${maxAttempts} attempts).`,
		);
	}

	try {
		return fn();
	} finally {
		// Only remove the lockfile if it still belongs to this ownerToken.
		try {
			const current = JSON.parse(readFileSync(lockPath, "utf8")) as { ownerToken?: string };
			if (current?.ownerToken === ownerToken) {
				rmSync(lockPath, { force: true });
			}
		} catch {
			// Best-effort cleanup
		}
	}
}

export function appendCheckedJsonl<T>(filePath: string, payload: T): CheckedJsonlEnvelope<T> {
	return withFileLock(filePath, () => {
		mkdirSync(dirname(filePath), { recursive: true });
		let nextSeq = 1;
		if (existsSync(filePath)) {
			const existing = readCheckedJsonlWithRecovery<T>(filePath);
			nextSeq = existing.records.length + existing.recoveredSkippedLines + 1;
		}
		const envelope: CheckedJsonlEnvelope<T> = {
			seq: nextSeq,
			sha256: lineHash(nextSeq, payload),
			payload,
		};
		appendFileSync(filePath, `${JSON.stringify(envelope)}\n`, "utf8");
		return envelope;
	});
}

/**
 * Reads a checksummed JSONL log and recovers cleanly from torn/truncated or
 * tampered lines without discarding valid history.
 */
export function readCheckedJsonlWithRecovery<T>(filePath: string): CheckedJsonlReadResult<T> {
	if (!existsSync(filePath)) {
		return { records: [], recoveredSkippedLines: 0, integrityErrors: [] };
	}
	const raw = readFileSync(filePath, "utf8");
	const lines = raw.split(/\r?\n/);
	const records: T[] = [];
	const integrityErrors: string[] = [];
	let recoveredSkippedLines = 0;

	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		if (!trimmed) continue;
		try {
			const env = JSON.parse(trimmed) as Partial<CheckedJsonlEnvelope<T>>;
			if (
				typeof env?.seq !== "number" ||
				typeof env?.sha256 !== "string" ||
				env.payload === undefined
			) {
				recoveredSkippedLines += 1;
				integrityErrors.push(`Line ${i + 1}: malformed envelope structure.`);
				continue;
			}
			const expected = lineHash(env.seq, env.payload);
			if (expected !== env.sha256) {
				recoveredSkippedLines += 1;
				integrityErrors.push(`Line ${i + 1} (seq ${env.seq}): SHA-256 mismatch.`);
				continue;
			}
			records.push(env.payload);
		} catch {
			recoveredSkippedLines += 1;
			integrityErrors.push(`Line ${i + 1}: truncated or unparseable JSON (torn write).`);
		}
	}

	return { records, recoveredSkippedLines, integrityErrors };
}

/**
 * Atomic JSON write using temp file + rename under file lock, paired with a
 * SHA-256 integrity envelope so partial writes never corrupt operational state.
 */
export function writeJsonAtomic<T>(filePath: string, payload: T): void {
	withFileLock(filePath, () => {
		mkdirSync(dirname(filePath), { recursive: true });
		const envelope = {
			schemaVersion: 1,
			sha256: sha256Hex(canonicalizeJson(payload)),
			payload,
		};
		const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
		writeFileSync(tmpPath, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
		renameSync(tmpPath, filePath);
	});
}

export function readJsonAtomicWithIntegrity<T>(filePath: string): {
	data: T | null;
	corrupted: boolean;
	error?: string;
} {
	if (!existsSync(filePath)) return { data: null, corrupted: false };
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
			schemaVersion?: number;
			sha256?: string;
			payload?: T;
		};
		if (parsed?.schemaVersion !== 1 || typeof parsed.sha256 !== "string" || !parsed.payload) {
			return { data: null, corrupted: true, error: "Malformed operational state envelope." };
		}
		const expected = sha256Hex(canonicalizeJson(parsed.payload));
		if (expected !== parsed.sha256) {
			return { data: null, corrupted: true, error: "Operational state SHA-256 mismatch." };
		}
		return { data: parsed.payload, corrupted: false };
	} catch (err) {
		return {
			data: null,
			corrupted: true,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function appendConversationTurn(
	stateRootDir: string,
	turn: PodaConversationTurn,
): CheckedJsonlEnvelope<PodaConversationTurn> {
	const scrubbedPrompt = scrubTextForPersistence(turn.redactedPrompt, turn.dataClass).scrubbed;
	const scrubbedResp = scrubTextForPersistence(turn.responseSummary, turn.dataClass).scrubbed;
	const safeTurn: PodaConversationTurn = {
		...turn,
		redactedPrompt: scrubbedPrompt,
		responseSummary: scrubbedResp,
	};
	return appendCheckedJsonl(getConversationLogPath(stateRootDir, turn.conversationId), safeTurn);
}

export function loadConversationHistory(
	stateRootDir: string,
	conversationId: string,
): CheckedJsonlReadResult<PodaConversationTurn> {
	return readCheckedJsonlWithRecovery<PodaConversationTurn>(
		getConversationLogPath(stateRootDir, conversationId),
	);
}

export function saveOperationalState(
	stateRootDir: string,
	state: PodaOperationalState,
): void {
	// Scrub workspace delta summaries before writing operational state.
	const safeState: PodaOperationalState = {
		...state,
		workspaceDeltas: state.workspaceDeltas.map((d) => ({
			...d,
			summary: scrubTextForPersistence(d.summary, state.stickyDataClass, 240).scrubbed,
		})),
	};
	writeJsonAtomic(getOperationalStatePath(stateRootDir, state.conversationId), safeState);
}

export function loadOperationalState(
	stateRootDir: string,
	conversationId: string,
): { state: PodaOperationalState | null; corrupted: boolean; error?: string } {
	const res = readJsonAtomicWithIntegrity<PodaOperationalState>(
		getOperationalStatePath(stateRootDir, conversationId),
	);
	return { state: res.data, corrupted: res.corrupted, error: res.error };
}

// ---------------------------------------------------------------------------
// P05.0: Per-session execution locks, separated session storage & retention
// ---------------------------------------------------------------------------

export function getAuthorizedSessionStoreDir(
	stateRootDir: string,
	harness: string,
	sessionId: string,
): string {
	const safeHarness = harness.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
	const safeSid = sessionId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
	return join(stateRootDir, "sessions", safeHarness, safeSid);
}

export function getSessionExecutionLockPath(stateRootDir: string, sessionId: string): string {
	const safeSid = sessionId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
	return join(stateRootDir, "operational", "locks", `${safeSid}.session.lock`);
}

export class SessionExecutionLockError extends Error {
	public readonly status: SessionLockStatus;
	constructor(message: string, status: SessionLockStatus) {
		super(message);
		this.name = "SessionExecutionLockError";
		this.status = status;
	}
}

/**
 * Acquires an exclusive advisory lock for executing/resuming a single `sessionId`.
 * Reuses the PID-liveness check and atomic reclaim pattern from `withFileLock`
 * so concurrent active executions on the same session fail closed cleanly, while
 * locks left by crashed processes are safely reclaimed.
 */
export function acquireSessionExecutionLock(
	stateRootDir: string,
	sessionId: string,
	options?: {
		staleMs?: number;
		maxWaitAttempts?: number;
		waitIntervalMs?: number;
		ownerPid?: number;
		isPidAliveFn?: (pid: number) => boolean;
	},
): { status: SessionLockStatus; release: () => void } {
	const lockPath = getSessionExecutionLockPath(stateRootDir, sessionId);
	mkdirSync(dirname(lockPath), { recursive: true });
	const staleMs = options?.staleMs ?? 30_000;
	const maxAttempts = options?.maxWaitAttempts ?? 1;
	const waitIntervalMs = options?.waitIntervalMs ?? 2;
	const checkAlive = options?.isPidAliveFn ?? isProcessAlive;
	const ownerPid = options?.ownerPid ?? process.pid;
	const ownerToken = randomUUID();

	let lastBlockedByPid: number | null = null;
	let reclaimRetries = 0;
	for (let attempt = 0; attempt < maxAttempts + reclaimRetries; attempt++) {
		try {
			const fd = openSync(lockPath, "wx");
			try {
				writeFileSync(
					fd,
					JSON.stringify({ pid: ownerPid, ownerToken, sessionId, acquiredAt: Date.now() }),
					"utf8",
				);
			} finally {
				closeSync(fd);
			}
			const status: SessionLockStatus = {
				sessionId,
				lockPath,
				acquired: true,
				ownerPid,
				blockedByActivePid: null,
			};
			return {
				status,
				release: () => {
					try {
						const current = JSON.parse(readFileSync(lockPath, "utf8")) as { ownerToken?: string };
						if (current?.ownerToken === ownerToken) {
							rmSync(lockPath, { force: true });
						}
					} catch {
						// Best-effort release
					}
				},
			};
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw err;

			let lockOwnerPid: number | null = null;
			let mtimeMs = Date.now();
			try {
				const st = statSync(lockPath);
				mtimeMs = st.mtimeMs;
				const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
				if (typeof parsed?.pid === "number") lockOwnerPid = parsed.pid;
			} catch {
				// Partial/corrupt lock: check staleness only.
			}
			const ownerDead = lockOwnerPid !== null && !checkAlive(lockOwnerPid);
			const corruptAndStale = lockOwnerPid === null && Date.now() - mtimeMs > staleMs;
			if (ownerDead || corruptAndStale) {
				const tombPath = `${lockPath}.reclaim.${process.pid}.${randomUUID().slice(0, 8)}`;
				try {
					renameSync(lockPath, tombPath);
					rmSync(tombPath, { force: true });
					if (reclaimRetries < 3) {
						reclaimRetries += 1;
					}
				} catch {
					// Another process reclaimed concurrently.
				}
				continue;
			}
			lastBlockedByPid = lockOwnerPid;
			if (attempt + 1 < maxAttempts && waitIntervalMs > 0) {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitIntervalMs);
			}
		}
	}

	const blockedStatus: SessionLockStatus = {
		sessionId,
		lockPath,
		acquired: false,
		ownerPid,
		blockedByActivePid: lastBlockedByPid,
	};
	throw new SessionExecutionLockError(
		`Concurrent execution blocked for session "${sessionId}" (active lock held by PID ${lastBlockedByPid ?? "unknown"}).`,
		blockedStatus,
	);
}

export async function withSessionExecutionLock<T>(
	stateRootDir: string,
	sessionId: string,
	fn: () => Promise<T> | T,
	options?: Parameters<typeof acquireSessionExecutionLock>[2],
): Promise<T> {
	const handle = acquireSessionExecutionLock(stateRootDir, sessionId, options);
	try {
		return await fn();
	} finally {
		handle.release();
	}
}

/**
 * Controlled retention/cleanup for operational sessions.
 * Removes ONLY authorized session directories residing strictly under
 * `<stateRootDir>/sessions/` when explicitly requested, never touching user
 * home configs or temporary auth artifacts (those belong to capsule cleanup).
 */
export function pruneOperationalSessions(
	stateRootDir: string,
	state: PodaOperationalState,
	policy: SessionRetentionPolicy,
	nowMs = Date.now(),
): SessionRetentionReport {
	const entries = Object.values(state.sessions);
	const sortedDesc = [...entries].sort((a, b) => {
		const ta = Date.parse(a.lastActiveAt || a.createdAt || "") || 0;
		const tb = Date.parse(b.lastActiveAt || b.createdAt || "") || 0;
		return tb - ta;
	});
	const keptSessionIds: string[] = [];
	const prunedSessionIds: string[] = [];
	const removedSessionDirs: string[] = [];
	const keptReasonBySessionId: Record<string, string> = {};
	const sessionsRoot = resolve(stateRootDir, "sessions");
	const sessionsRootNorm = process.platform === "win32" ? sessionsRoot.toLowerCase() : sessionsRoot;

	let retainedCount = 0;
	for (const rec of sortedDesc) {
		const isActive = Boolean(policy.preserveActiveSession && state.activeSessionId === rec.sessionId);
		const lastActiveMs = Date.parse(rec.lastActiveAt || rec.createdAt || "");
		const ageMs = Number.isFinite(lastActiveMs) ? Math.max(0, nowMs - lastActiveMs) : 0;
		const expiredByAge = policy.maxIdleAgeMs > 0 && ageMs > policy.maxIdleAgeMs;
		const overMaxCount =
			policy.maxSessionsPerConversation >= 0 && retainedCount >= policy.maxSessionsPerConversation;

		if (isActive) {
			keptSessionIds.push(rec.sessionId);
			keptReasonBySessionId[rec.sessionId] = "active_session_preserved";
			retainedCount += 1;
			continue;
		}
		if (rec.retentionState === "revoked" || expiredByAge || overMaxCount) {
			prunedSessionIds.push(rec.sessionId);
			delete state.sessions[rec.sessionId];
			if (policy.deleteAuthorizedSessionDirsOnPrune && rec.authorizedSessionDir) {
				const resolvedDir = resolve(rec.authorizedSessionDir);
				const resolvedNorm = process.platform === "win32" ? resolvedDir.toLowerCase() : resolvedDir;
				if (resolvedNorm.startsWith(`${sessionsRootNorm}${sep}`) && existsSync(resolvedDir)) {
					try {
						rmSync(resolvedDir, { recursive: true, force: true });
						removedSessionDirs.push(resolvedDir);
					} catch {
						// Best-effort bounded cleanup
					}
				}
			}
			continue;
		}
		keptSessionIds.push(rec.sessionId);
		keptReasonBySessionId[rec.sessionId] = "within_retention_window";
		retainedCount += 1;
	}

	return {
		evaluatedAt: new Date(nowMs).toISOString(),
		keptSessionIds,
		prunedSessionIds,
		removedSessionDirs,
		keptReasonBySessionId,
	};
}
