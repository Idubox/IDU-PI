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
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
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

export function getVerificationReconciliationStorePath(stateRootDir: string): string {
	return join(stateRootDir, "experimental", "verification-reconciliations.jsonl");
}

export function getTelemetryCorrectionStorePath(stateRootDir: string): string {
	return join(stateRootDir, "experimental", "telemetry-corrections.jsonl");
}

export function getHistoricalCorrectionStorePath(stateRootDir: string): string {
	return join(stateRootDir, "experimental", "historical-corrections.jsonl");
}

export function getBillingReconciliationStorePath(stateRootDir: string): string {
	return join(stateRootDir, "experimental", "billing-reconciliations.jsonl");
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

export interface CheckedJsonlEnvelopeReadResult<T> {
	records: T[];
	envelopes: CheckedJsonlEnvelope<T>[];
	recoveredSkippedLines: number;
	integrityErrors: string[];
}

/**
 * Reads a checksummed JSONL log preserving both payloads and verifiable monotonic
 * store sequence numbers (`seq`), recovering cleanly from torn/tampered lines.
 */
export function readCheckedJsonlWithRecoveryAndEnvelopes<T>(
	filePath: string,
): CheckedJsonlEnvelopeReadResult<T> {
	if (!existsSync(filePath)) {
		return { records: [], envelopes: [], recoveredSkippedLines: 0, integrityErrors: [] };
	}
	const raw = readFileSync(filePath, "utf8");
	const lines = raw.split(/\r?\n/);
	const records: T[] = [];
	const envelopes: CheckedJsonlEnvelope<T>[] = [];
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
			envelopes.push({ seq: env.seq, sha256: env.sha256, payload: env.payload });
		} catch {
			recoveredSkippedLines += 1;
			integrityErrors.push(`Line ${i + 1}: truncated or unparseable JSON (torn write).`);
		}
	}

	return { records, envelopes, recoveredSkippedLines, integrityErrors };
}

/**
 * Reads a checksummed JSONL log and recovers cleanly from torn/truncated or
 * tampered lines without discarding valid history.
 */
export function readCheckedJsonlWithRecovery<T>(filePath: string): CheckedJsonlReadResult<T> {
	const full = readCheckedJsonlWithRecoveryAndEnvelopes<T>(filePath);
	return {
		records: full.records,
		recoveredSkippedLines: full.recoveredSkippedLines,
		integrityErrors: full.integrityErrors,
	};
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

export function isContainedRealpath(
	rootDir: string,
	targetPath: string,
): { contained: boolean; isSymlinkOrJunction: boolean; reason: string | null } {
	const resolvedRoot = resolve(rootDir);
	const resolvedTarget = resolve(targetPath);
	const rootLexNorm = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
	const targetLexNorm = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
	if (targetLexNorm === rootLexNorm || !targetLexNorm.startsWith(`${rootLexNorm}${sep}`)) {
		return {
			contained: false,
			isSymlinkOrJunction: false,
			reason: `Path "${targetPath}" escapes lexical boundary "${rootDir}".`,
		};
	}
	if (!existsSync(resolvedRoot) || !existsSync(resolvedTarget)) {
		return { contained: true, isSymlinkOrJunction: false, reason: null };
	}
	try {
		const targetLst = lstatSync(resolvedTarget);
		if (targetLst.isSymbolicLink()) {
			return {
				contained: false,
				isSymlinkOrJunction: true,
				reason: `Target "${resolvedTarget}" is a symlink/junction (refused unsafe traversal).`,
			};
		}
		const realRoot = realpathSync(resolvedRoot);
		const realTarget = realpathSync(resolvedTarget);
		const rrNorm = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
		const rtNorm = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
		if (rtNorm === rrNorm || !rtNorm.startsWith(`${rrNorm}${sep}`)) {
			return {
				contained: false,
				isSymlinkOrJunction: true,
				reason: `Resolved realpath "${realTarget}" escapes root "${realRoot}".`,
			};
		}
		return { contained: true, isSymlinkOrJunction: false, reason: null };
	} catch (err: unknown) {
		return {
			contained: false,
			isSymlinkOrJunction: false,
			reason: err instanceof Error ? err.message : String(err),
		};
	}
}

export function enforceRestrictivePermissions(targetPath: string, isDirectory: boolean): void {
	try {
		if (existsSync(targetPath)) {
			chmodSync(targetPath, isDirectory ? 0o700 : 0o600);
		}
	} catch {
		// Best-effort on Windows NTFS (mode bits are partial; container/ACL isolation still documented).
	}
}

export function scanDirectoryForCredentialLeaks(dirPath: string): Array<{ file: string; matchCount: number }> {
	if (!existsSync(dirPath)) return [];
	const findings: Array<{ file: string; matchCount: number }> = [];
	const walk = (cur: string) => {
		for (const entry of readdirSync(cur, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			const full = join(cur, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				const raw = readFileSync(full, "utf8");
				let hits = 0;
				for (const re of SECRET_PATTERNS) {
					const clone = new RegExp(re.source, re.flags);
					const m = raw.match(clone);
					if (m) hits += m.length;
				}
				if (hits > 0) findings.push({ file: full, matchCount: hits });
			} catch {
				// Ignore binary/unreadable files
			}
		}
	};
	walk(dirPath);
	return findings;
}

const ACTIVE_IN_PROCESS_LOCKS = new Map<string, { ownerToken: string; pid: number; acquiredAt: number }>();

function lockKeyNorm(lockPath: string): string {
	const r = resolve(lockPath);
	return process.platform === "win32" ? r.toLowerCase() : r;
}

export function readOsProcessStartTimeMs(pid: number): number | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (pid === process.pid) {
		return Math.round(Date.now() - process.uptime() * 1000);
	}
	try {
		if (process.platform === "linux" && existsSync(`/proc/${pid}/stat`)) {
			const statRaw = readFileSync(`/proc/${pid}/stat`, "utf8");
			const rparen = statRaw.lastIndexOf(")");
			if (rparen > 0) {
				const fields = statRaw.slice(rparen + 2).trim().split(/\s+/);
				const startTicks = Number(fields[19]);
				if (Number.isFinite(startTicks) && startTicks > 0) {
					const uptimeRaw = readFileSync("/proc/uptime", "utf8");
					const hostUptimeSec = Number(uptimeRaw.trim().split(/\s+/)[0]);
					if (Number.isFinite(hostUptimeSec)) {
						const clkTck = 100;
						const procAgeSec = Math.max(0, hostUptimeSec - startTicks / clkTck);
						return Math.round(Date.now() - procAgeSec * 1000);
					}
				}
			}
		} else if (process.platform === "win32") {
			const out = execFileSync(
				"powershell",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
				],
				{ encoding: "utf8", timeout: 2500 },
			).trim();
			const parsed = Date.parse(out);
			if (Number.isFinite(parsed)) return parsed;
		}
	} catch {
		return null;
	}
	return null;
}

export function verifyLockOwnerIdentity(
	info: {
		pid: number;
		acquiredAt: number;
		ownerProcessStartedAtMs?: number;
		ownerInstanceTag?: string;
	},
	options?: {
		staleMs?: number;
		readStartTimeFn?: (pid: number) => number | null;
	},
): boolean {
	const readStart = options?.readStartTimeFn ?? readOsProcessStartTimeMs;
	const osStartedAt = readStart(info.pid);
	if (osStartedAt !== null) {
		// If the OS process at `pid` started AFTER the lock was acquired (>2s clock tolerance),
		// the original lock owner died and the OS recycled the PID!
		if (osStartedAt > info.acquiredAt + 2_000) {
			return false;
		}
		if (
			typeof info.ownerProcessStartedAtMs === "number" &&
			Math.abs(osStartedAt - info.ownerProcessStartedAtMs) > 5_000
		) {
			return false;
		}
		return true;
	}
	// If OS start time could not be proven on a stale lock older than staleMs, do NOT blindly trust bare PID.
	const staleMs = options?.staleMs ?? 300_000;
	return Date.now() - info.acquiredAt <= staleMs;
}

export function isSessionExecutionLocked(
	stateRootDir: string,
	sessionId: string,
	options?: {
		staleMs?: number;
		isPidAliveFn?: (pid: number) => boolean;
		verifyPidIdentityFn?: (info: {
			pid: number;
			acquiredAt: number;
			ownerProcessStartedAtMs?: number;
			ownerInstanceTag?: string;
		}) => boolean;
	},
): boolean {
	const lockPath = getSessionExecutionLockPath(stateRootDir, sessionId);
	if (ACTIVE_IN_PROCESS_LOCKS.has(lockKeyNorm(lockPath))) {
		return true;
	}
	if (!existsSync(lockPath)) return false;
	const checkAlive = options?.isPidAliveFn ?? isProcessAlive;
	const staleMs = options?.staleMs ?? 300_000;
	try {
		const st = statSync(lockPath);
		const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as {
			pid?: unknown;
			acquiredAt?: unknown;
			ownerProcessStartedAtMs?: unknown;
			ownerInstanceTag?: unknown;
		};
		if (typeof parsed?.pid !== "number") {
			return Date.now() - st.mtimeMs <= staleMs;
		}
		if (!checkAlive(parsed.pid)) return false;
		const info = {
			pid: parsed.pid,
			acquiredAt: typeof parsed.acquiredAt === "number" ? parsed.acquiredAt : st.mtimeMs,
			ownerProcessStartedAtMs:
				typeof parsed.ownerProcessStartedAtMs === "number"
					? parsed.ownerProcessStartedAtMs
					: undefined,
			ownerInstanceTag:
				typeof parsed.ownerInstanceTag === "string" ? parsed.ownerInstanceTag : undefined,
		};
		const idOk = options?.verifyPidIdentityFn
			? options.verifyPidIdentityFn(info)
			: verifyLockOwnerIdentity(info, { staleMs });
		return idOk;
	} catch {
		return false;
	}
}

/**
 * Acquires an exclusive advisory lock for executing/resuming a single `sessionId`.
 * Protects against concurrent processes, same-process double locks, crashed locks,
 * and OS PID reuse via optional PID-identity verification.
 */
export function acquireSessionExecutionLock(
	stateRootDir: string,
	sessionId: string,
	options?: {
		staleMs?: number;
		maxWaitAttempts?: number;
		waitIntervalMs?: number;
		ownerPid?: number;
		ownerInstanceTag?: string;
		isPidAliveFn?: (pid: number) => boolean;
		verifyPidIdentityFn?: (info: {
			pid: number;
			acquiredAt: number;
			ownerProcessStartedAtMs?: number;
			ownerInstanceTag?: string;
		}) => boolean;
	},
): { status: SessionLockStatus; release: () => void } {
	const lockPath = getSessionExecutionLockPath(stateRootDir, sessionId);
	const key = lockKeyNorm(lockPath);
	const ownerPid = options?.ownerPid ?? process.pid;

	// Fail closed immediately on double-locking inside the same process/PID.
	const existingInProc = ACTIVE_IN_PROCESS_LOCKS.get(key);
	if (existingInProc && existingInProc.pid === ownerPid) {
		throw new SessionExecutionLockError(
			`Double lock refused for session "${sessionId}" inside PID ${ownerPid}.`,
			{
				sessionId,
				lockPath,
				acquired: false,
				ownerPid,
				blockedByActivePid: existingInProc.pid,
			},
		);
	}

	const locksDir = dirname(lockPath);
	mkdirSync(locksDir, { recursive: true });
	enforceRestrictivePermissions(locksDir, true);
	const staleMs = options?.staleMs ?? 300_000;
	const maxAttempts = options?.maxWaitAttempts ?? 1;
	const waitIntervalMs = options?.waitIntervalMs ?? 2;
	const checkAlive = options?.isPidAliveFn ?? isProcessAlive;
	const ownerToken = randomUUID();
	const ownerProcessStartedAtMs =
		ownerPid === process.pid ? Math.round(Date.now() - process.uptime() * 1000) : undefined;
	const ownerInstanceTag = options?.ownerInstanceTag ?? `${process.pid}-${process.hrtime.bigint().toString()}`;

	let lastBlockedByPid: number | null = null;
	let reclaimRetries = 0;
	for (let attempt = 0; attempt < maxAttempts + reclaimRetries; attempt++) {
		try {
			const acquiredAt = Date.now();
			const fd = openSync(lockPath, "wx", 0o600);
			try {
				writeFileSync(
					fd,
					JSON.stringify({
						pid: ownerPid,
						ownerToken,
						ownerProcessStartedAtMs,
						ownerInstanceTag,
						sessionId,
						acquiredAt,
					}),
					"utf8",
				);
			} finally {
				closeSync(fd);
			}
			enforceRestrictivePermissions(lockPath, false);
			ACTIVE_IN_PROCESS_LOCKS.set(key, { ownerToken, pid: ownerPid, acquiredAt });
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
					const active = ACTIVE_IN_PROCESS_LOCKS.get(key);
					if (active?.ownerToken === ownerToken) {
						ACTIVE_IN_PROCESS_LOCKS.delete(key);
					}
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
			let lockAcquiredAt: number | null = null;
			let lockProcessStartedAtMs: number | undefined;
			let lockInstanceTag: string | undefined;
			let mtimeMs = Date.now();
			try {
				const st = statSync(lockPath);
				mtimeMs = st.mtimeMs;
				const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as {
					pid?: unknown;
					acquiredAt?: unknown;
					ownerProcessStartedAtMs?: unknown;
					ownerInstanceTag?: unknown;
				};
				if (typeof parsed?.pid === "number") lockOwnerPid = parsed.pid;
				if (typeof parsed?.acquiredAt === "number") lockAcquiredAt = parsed.acquiredAt;
				if (typeof parsed?.ownerProcessStartedAtMs === "number") {
					lockProcessStartedAtMs = parsed.ownerProcessStartedAtMs;
				}
				if (typeof parsed?.ownerInstanceTag === "string") lockInstanceTag = parsed.ownerInstanceTag;
			} catch {
				// Partial/corrupt lock: check staleness only.
			}
			const ownerDead = lockOwnerPid !== null && !checkAlive(lockOwnerPid);
			const identityCheck =
				lockOwnerPid !== null && checkAlive(lockOwnerPid)
					? options?.verifyPidIdentityFn
						? options.verifyPidIdentityFn({
								pid: lockOwnerPid,
								acquiredAt: lockAcquiredAt ?? mtimeMs,
								ownerProcessStartedAtMs: lockProcessStartedAtMs,
								ownerInstanceTag: lockInstanceTag,
							})
						: verifyLockOwnerIdentity(
								{
									pid: lockOwnerPid,
									acquiredAt: lockAcquiredAt ?? mtimeMs,
									ownerProcessStartedAtMs: lockProcessStartedAtMs,
									ownerInstanceTag: lockInstanceTag,
								},
								{ staleMs },
							)
					: false;
			const pidReused = lockOwnerPid !== null && checkAlive(lockOwnerPid) && !identityCheck;
			const corruptAndStale = lockOwnerPid === null && Date.now() - mtimeMs > staleMs;
			if (ownerDead || pidReused || corruptAndStale) {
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
			// Hold the session execution lock under mutual exclusion BEFORE mutating/deleting session state
			// or directory on disk — eliminating check-then-act TOCTOU races between execution and pruning.
			let lockHandle: { release: () => void } | null = null;
			try {
				lockHandle = acquireSessionExecutionLock(stateRootDir, rec.sessionId, {
					maxWaitAttempts: 1,
				});
			} catch (err: unknown) {
				if (err instanceof SessionExecutionLockError) {
					keptSessionIds.push(rec.sessionId);
					keptReasonBySessionId[rec.sessionId] = "execution_lock_active";
					retainedCount += 1;
					continue;
				}
				throw err;
			}
			try {
				prunedSessionIds.push(rec.sessionId);
				delete state.sessions[rec.sessionId];
				if (policy.deleteAuthorizedSessionDirsOnPrune && rec.authorizedSessionDir) {
					const resolvedDir = resolve(rec.authorizedSessionDir);
					const containment = isContainedRealpath(sessionsRoot, resolvedDir);
					if (containment.contained && existsSync(resolvedDir)) {
						try {
							rmSync(resolvedDir, { recursive: true, force: true });
							removedSessionDirs.push(resolvedDir);
						} catch {
							// Best-effort bounded cleanup
						}
					} else if (containment.isSymlinkOrJunction && existsSync(resolvedDir)) {
						keptReasonBySessionId[rec.sessionId] = `symlink_or_junction_escape_blocked:${containment.reason ?? ""}`;
					}
				}
			} finally {
				lockHandle.release();
			}
			continue;
		}
		keptSessionIds.push(rec.sessionId);
		keptReasonBySessionId[rec.sessionId] = "within_retention_window";
		retainedCount += 1;
	}

	void sessionsRootNorm;

	return {
		evaluatedAt: new Date(nowMs).toISOString(),
		keptSessionIds,
		prunedSessionIds,
		removedSessionDirs,
		keptReasonBySessionId,
	};
}
