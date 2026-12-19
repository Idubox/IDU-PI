import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendCheckedJsonl,
	buildSessionIdentity,
	readCheckedJsonlWithRecovery,
	readJsonAtomicWithIntegrity,
	scrubTextForPersistence,
	withFileLock,
	writeJsonAtomic,
} from "../src/poda/stores.js";

test("P00 Check 3: scrubTextForPersistence protects D1 private PII/paths, D2 hash-only, and blocks D3 verbatim", () => {
	const d3 = scrubTextForPersistence("my prod password=supersecretvalue and sk-1234567890abcdef", "D3");
	assert.equal(d3.redactedCount, 1);
	assert.doesNotMatch(d3.scrubbed, /supersecretvalue|sk-123456/);
	assert.match(d3.scrubbed, /REDACTED_D3_POLICY/);

	// D2 restricted data MUST NOT be stored in plaintext -> hash-only digest!
	const d2 = scrubTextForPersistence("Confidential customer invoice 98421 for Acme Corp", "D2");
	assert.equal(d2.redactedCount, 1);
	assert.doesNotMatch(d2.scrubbed, /98421|Acme/);
	assert.match(d2.scrubbed, /REDACTED_D2_POLICY sha256=/);

	// D1 internal data strips credentials, emails, and user home paths, and bounds length.
	const d1 = scrubTextForPersistence(
		"Contact alice@internal.corp at C:\\Users\\alice\\repo with Bearer eyJhbGciOiJIUzI1NiJ9.payload123456.sig7890 and ghp_1234567890abcdefghij",
		"D1",
	);
	assert.ok(d1.redactedCount >= 4);
	assert.doesNotMatch(d1.scrubbed, /alice@internal\.corp|C:\\Users\\alice|eyJhbGci|ghp_123456/);
	assert.match(d1.scrubbed, /REDACTED_PRIVATE/);
	assert.match(d1.scrubbed, /REDACTED_SECRET/);
	assert.ok(d1.scrubbed.length <= 240);
});

test("P00 Condition 4: checked JSONL recovers cleanly from torn writes and tampered checksums without losing valid turns", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-store-"));
	try {
		const logPath = join(dir, "conv.jsonl");
		appendCheckedJsonl(logPath, { turn: 1, text: "valid turn 1" });
		appendCheckedJsonl(logPath, { turn: 2, text: "valid turn 2" });
		// Simulate a torn/truncated crash write and a tampered checksum line.
		appendFileSync(logPath, '{"seq":3,"sha256":"deadbeef","payload":{"turn":3,"text":"tampered"}}\n', "utf8");
		appendFileSync(logPath, '{"seq":4,"sha256":"abc","payload":{"turn":4', "utf8");

		const recovered = readCheckedJsonlWithRecovery<{ turn: number; text: string }>(logPath);
		assert.equal(recovered.records.length, 2);
		assert.equal(recovered.records[0].turn, 1);
		assert.equal(recovered.records[1].turn, 2);
		assert.equal(recovered.recoveredSkippedLines, 2);
		assert.equal(recovered.integrityErrors.length, 2);

		// Atomic JSON snapshot verifies integrity and detects tampering.
		const snapPath = join(dir, "state.json");
		writeJsonAtomic(snapPath, { activeSessionId: "s-1", turnCount: 2 });
		const okRead = readJsonAtomicWithIntegrity<{ activeSessionId: string; turnCount: number }>(snapPath);
		assert.equal(okRead.corrupted, false);
		assert.equal(okRead.data?.activeSessionId, "s-1");

		const raw = readFileSync(snapPath, "utf8").replace('"turnCount": 2', '"turnCount": 99');
		writeFileSync(snapPath, raw, "utf8");
		const badRead = readJsonAtomicWithIntegrity(snapPath);
		assert.equal(badRead.corrupted, true);
		assert.equal(badRead.data, null);

		// Check 2: Lock owned by a LIVE PID is NEVER broken even if mtime exceeds staleMs!
		const liveTarget = join(dir, "live-owner.json");
		const liveLock = `${liveTarget}.lock`;
		writeFileSync(liveLock, JSON.stringify({ pid: process.pid, ownerToken: "active-1", acquiredAt: 1 }), "utf8");
		const oldTime = new Date(Date.now() - 120_000);
		utimesSync(liveLock, oldTime, oldTime);
		assert.throws(
			() =>
				withFileLock(liveTarget, () => "must-not-write", {
					staleMs: 1_000,
					maxWaitAttempts: 3,
					isPidAliveFn: () => true,
				}),
			/active process holds the lock/,
		);
		rmSync(liveLock, { force: true });

		// Lock owned by a confirmed DEAD PID IS atomically reclaimed.
		const deadTarget = join(dir, "dead-owner.json");
		const deadLock = `${deadTarget}.lock`;
		writeFileSync(deadLock, JSON.stringify({ pid: 999999, ownerToken: "dead-1", acquiredAt: 1 }), "utf8");
		utimesSync(deadLock, oldTime, oldTime);
		const result = withFileLock(deadTarget, () => "reclaimed-ok", {
			staleMs: 1_000,
			isPidAliveFn: () => false,
		});
		assert.equal(result, "reclaimed-ok");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P00 Condition 5: session identity fingerprint changes when any identity field changes", () => {
	const base: Omit<import("../src/poda/types.js").PodaSessionIdentity, "fingerprintSha256"> = {
		projectId: "proj-a",
		workspacePath: "/repo/a",
		accountKey: "acct-1",
		model: "sonnet-4",
		harness: "codex",
		cliVersion: "0.20.0",
		toolConfigHash: "t-hash-1",
		effectivePolicyHash: "p-hash-1",
		capsuleIsolation: "certified",
	};
	const idBase = buildSessionIdentity(base);
	const mutations: Array<Partial<typeof base>> = [
		{ projectId: "proj-b" },
		{ workspacePath: "/repo/b" },
		{ accountKey: "acct-2" },
		{ model: "gpt-5" },
		{ harness: "pi" },
		{ cliVersion: "0.21.0" },
		{ toolConfigHash: "t-hash-2" },
		{ effectivePolicyHash: "p-hash-2" },
		{ capsuleIsolation: "partial" },
	];
	for (const m of mutations) {
		const mutated = buildSessionIdentity({ ...base, ...m });
		assert.notEqual(
			mutated.fingerprintSha256,
			idBase.fingerprintSha256,
			`Expected fingerprint change for mutation ${JSON.stringify(m)}`,
		);
	}
});
