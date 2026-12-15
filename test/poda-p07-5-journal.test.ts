import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PodaEventJournal, readPodaJournal } from "../src/poda/poda-event-journal.js";

test("P07.5 event journal redacts secrets and tokens but keeps usage counters", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-journal-"));
	const path = join(dir, "journal.jsonl");
	const journal = new PodaEventJournal(path, "mission-journal", () => "2026-12-15T00:00:00.000Z");
	journal.append("mission_started", {
		authorizationReference: "P07.5-TEST",
		token: "super-secret-token",
		apiKey: "sk-1234567890abcdef",
		grossTokens: 1234,
		tokenExpiresAtEpochMs: 999,
		nested: { password: "hunter2", sessionId: "session-1" },
		hostPath: "C:\\Users\\someone\\private\\file.txt",
	});
	journal.append("tool_event", { toolName: "read", path: "/memory/other-arm.txt", isError: true });
	writeFileSync(path, '{"not":"valid"\n', { flag: "a" });
	const events = readPodaJournal(path);
	assert.equal(events.length, 2);
	const started = events[0].data as Record<string, unknown>;
	assert.equal(started.token, "[REDACTED]");
	assert.equal(started.apiKey, "[REDACTED]");
	assert.equal(started.grossTokens, 1234);
	assert.equal(started.tokenExpiresAtEpochMs, 999);
	assert.equal((started.nested as Record<string, unknown>).password, "[REDACTED]");
	assert.equal((started.nested as Record<string, unknown>).sessionId, "session-1");
	assert.equal(started.hostPath, "<host-home-path>");
	assert.equal(events[1].data.toolName, "read");
});

test("P07.5 event journal never stores raw prompts or capability tokens in the smoke-style event shape", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-journal-"));
	const path = join(dir, "journal.jsonl");
	const journal = new PodaEventJournal(path, "mission-journal");
	journal.append("executor_response", {
		summary: "[simulated model] Turn complete",
		capabilityToken: "abc123",
		rawPrompt: "secret prompt text",
	});
	const text = readFileSync(path, "utf8");
	assert.equal(text.includes("abc123"), false);
	assert.equal(text.includes("secret prompt text"), false);
	assert.match(text, /simulated model/);
});
