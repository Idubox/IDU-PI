import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	ACCOUNT_BREAKER_BACKOFF_MS,
	ACCOUNT_BREAKER_MAX_MS,
	estimateCensoredTimeoutMs,
	evaluateRemediationsForDispatch,
	loadRemediations,
	maybeQuarantineVersionByProtocolRate,
	namesModelProblem,
	openAccountBreaker,
	openVersionQuarantine,
	quarantineStands,
	recordRunOutcomeForRemediations,
	releaseHarnessQuarantines,
	resolveAccountKey,
	resolveModelKey,
	upsertTimeoutOverride,
} from "../src/remediations.js";
import { contractHash, type CapabilityReport } from "../src/cli-capabilities.js";
import { checkChangedCli } from "../src/cli-changed.js";

test("corrupt remediations.json fails open and --no-rules produces activeRuleSetHash: null bypassing breakers & quarantines", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-killswitch-"));
	try {
		// 1. Corrupt remediations.json must fail-open without throwing
		writeFileSync(join(iduHome, "remediations.json"), "{corrupt-json!!!", "utf8");
		const corruptVerdict = evaluateRemediationsForDispatch({
			profileName: "consult-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			iduHome,
		});
		assert.equal(corruptVerdict.corruptStoreRecovered, true);
		assert.equal(corruptVerdict.blockedBy, null);
		assert.equal(corruptVerdict.activeRuleSetHash, "none");

		// 2. Active account breaker blocks BOTH consult-1 and design-1 (shared accountKey, not profile name)
		const acctKey = resolveAccountKey({ harness: "claude", provider: "anthropic", model: "opus" });
		assert.equal(acctKey, "anthropic:claude-subscription");
		openAccountBreaker({
			accountKey: acctKey,
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 rate limit",
			iduHome,
		});
		openVersionQuarantine({
			harness: "claude",
			cliVersion: "2.1.0",
			errorClass: "HARNESS_ERROR_ENVELOPE",
			reason: "Malformed output",
			iduHome,
		});

		const blockedConsult = evaluateRemediationsForDispatch({
			profileName: "consult-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			iduHome,
		});
		const blockedDesign = evaluateRemediationsForDispatch({
			profileName: "design-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			iduHome,
		});
		assert.equal(blockedConsult.blockedBy?.kind, "account_breaker");
		assert.equal(blockedDesign.blockedBy?.kind, "account_breaker");
		assert.ok(blockedConsult.activeRuleSetHash && blockedConsult.activeRuleSetHash !== "none");

		// 3. --no-rules / IDU_NO_RULES=1 sets activeRuleSetHash: null and ignores breakers + quarantines
		const bypassedFlag = evaluateRemediationsForDispatch({
			profileName: "consult-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			noRules: true,
			iduHome,
		});
		assert.equal(bypassedFlag.noRulesActive, true);
		assert.equal(bypassedFlag.activeRuleSetHash, null);
		assert.equal(bypassedFlag.blockedBy, null);
		assert.deepEqual(bypassedFlag.matchedRuleIds, []);

		const bypassedEnv = evaluateRemediationsForDispatch({
			profileName: "consult-1",
			profile: { harness: "claude", provider: "anthropic", model: "opus" },
			cliVersion: "2.1.0",
			baseTimeoutMs: 600_000,
			env: { IDU_NO_RULES: "1" },
			iduHome,
		});
		assert.equal(bypassedEnv.noRulesActive, true);
		assert.equal(bypassedEnv.activeRuleSetHash, null);
		assert.equal(bypassedEnv.blockedBy, null);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("account breaker uses bounded escalating backoff (15m -> 1h -> 4h, max 6h) and honors retryAfterMs", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-backoff-"));
	try {
		const t0 = Date.parse("2026-12-07T12:00:00.000Z");
		const b1 = openAccountBreaker({
			accountKey: "nan:default",
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 #1",
			iduHome,
			nowMs: t0,
		});
		assert.equal(Date.parse(b1.expiresAt) - t0, ACCOUNT_BREAKER_BACKOFF_MS[0]);

		const b2 = openAccountBreaker({
			accountKey: "nan:default",
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 #2",
			iduHome,
			nowMs: t0 + 1000,
		});
		assert.equal(Date.parse(b2.expiresAt) - (t0 + 1000), ACCOUNT_BREAKER_BACKOFF_MS[1]);

		const b3 = openAccountBreaker({
			accountKey: "nan:default",
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 #3",
			iduHome,
			nowMs: t0 + 2000,
		});
		assert.equal(Date.parse(b3.expiresAt) - (t0 + 2000), ACCOUNT_BREAKER_BACKOFF_MS[2]);

		// Explicit retryAfterMs > 6h must still be capped at 6h (no rigid 24h lock)
		const bCapped = openAccountBreaker({
			accountKey: "openai:default",
			errorClass: "QUOTA_EXHAUSTED",
			reason: "429 huge retry-after",
			retryAfterMs: 24 * 60 * 60 * 1000,
			iduHome,
			nowMs: t0,
		});
		assert.equal(Date.parse(bCapped.expiresAt) - t0, ACCOUNT_BREAKER_MAX_MS);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("Kaplan-Meier right-censored timeout estimator raises timeout on 3 censored timeouts instead of lowering it, keeps n<5 unchanged, and respects floorMs", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-km-"));
	try {
		// Small sample (n < 5) must NOT adjust
		const small = estimateCensoredTimeoutMs(
			[
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 60_000, timedOut: false },
			],
			{ currentTimeoutMs: 300_000, floorMs: 300_000, hardMaxMs: 1_800_000 },
		);
		assert.equal(small.action, "keep");
		assert.equal(small.recommendedTimeoutMs, 300_000);

		// 2 fast completions + 3 censored timeouts at 300s -> raw average would be 204s (downward bias!),
		// but Kaplan-Meier sees right-censored upper tail and steps UP to min(300s * 1.5, hardMax) = 450s!
		const censored = upsertTimeoutOverride({
			profile: "work-1",
			samples: [
				{ durationMs: 45_000, timedOut: false },
				{ durationMs: 75_000, timedOut: false },
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 300_000, timedOut: true },
				{ durationMs: 300_000, timedOut: true },
			],
			currentTimeoutMs: 300_000,
			floorMs: 300_000,
			hardMaxMs: 1_800_000,
			iduHome,
		});
		assert.equal(censored.estimate.upperTailCensored, true);
		assert.equal(censored.estimate.action, "increase");
		assert.equal(censored.estimate.recommendedTimeoutMs, 450_000);
		assert.ok(censored.entry && censored.entry.timeoutMs === 450_000);

		// Dispatch applies the 450s override cleanly
		const verdict = evaluateRemediationsForDispatch({
			profileName: "work-1",
			profile: { harness: "opencode", provider: "nan", model: "deepseek-v4-flash" },
			baseTimeoutMs: 300_000,
			floorTimeoutMs: 300_000,
			hardMaxTimeoutMs: 1_800_000,
			iduHome,
		});
		assert.equal(verdict.timeoutOverrideApplied, true);
		assert.equal(verdict.effectiveTimeoutMs, 450_000);

		// Uncensored fast runs must still never drop below compiled floorMs
		const floorCheck = estimateCensoredTimeoutMs(
			[
				{ durationMs: 10_000, timedOut: false },
				{ durationMs: 12_000, timedOut: false },
				{ durationMs: 15_000, timedOut: false },
				{ durationMs: 18_000, timedOut: false },
				{ durationMs: 20_000, timedOut: false },
			],
			{ currentTimeoutMs: 300_000, floorMs: 300_000, hardMaxMs: 1_800_000 },
		);
		assert.ok(floorCheck.recommendedTimeoutMs >= 300_000, "must never drop below compiled floorMs");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("the changed-CLI local check integrates with remediations.json: quarantines an unsafe version and auto-releases when fixed SHA passes", async () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-canary-"));
	try {
		const report = (version: string, sha: string, unsafe: boolean): CapabilityReport => ({
			harness: "opencode",
			version,
			sha,
			contract: contractHash("opencode"),
			at: new Date().toISOString(),
			tookMs: 1,
			checks: [unsafe ? { id: "isolation", state: "failed", detail: "malformed output" } : { id: "start", state: "ok", detail: "" }],
		});
		// Seed v2.3.0
		await checkChangedCli({
			harness: "opencode",
			fingerprint: { cliVersion: "2.3.0", cliBinarySha256: "sha-230" },
			iduHome,
			check: async () => report("2.3.0", "sha-230", false),
		});

		// Upgrade to broken v2.4.0 -> triggers 1 local check -> opens quarantine in remediations.json
		let canaryCount = 0;
		const failedCanary = await checkChangedCli({
			harness: "opencode",
			fingerprint: { cliVersion: "2.4.0", cliBinarySha256: "sha-240-bad" },
			iduHome,
			check: async () => {
				canaryCount += 1;
				return report("2.4.0", "sha-240-bad", true);
			},
			onUnsafe: (ev) => {
				openVersionQuarantine({
					harness: ev.harness,
					cliVersion: ev.cliVersion,
					cliBinarySha256: ev.cliBinarySha256,
					errorClass: "HARNESS_ERROR_ENVELOPE",
					reason: ev.reason,
					iduHome,
				});
			},
		});
		assert.equal(canaryCount, 1);
		assert.equal(failedCanary?.checks[0]?.state, "failed");
		assert.ok(loadRemediations({ iduHome }).doc.versionQuarantines["opencode@2.4.0"]);

		// Protocol rate threshold requires n >= 3
		const tooFew = maybeQuarantineVersionByProtocolRate({
			harness: "pi",
			cliVersion: "1.0.0",
			protocolFailures: 2,
			totalRuns: 2,
			errorClass: "EMPTY_TERMINAL_RESULT",
			iduHome,
		});
		assert.equal(tooFew, null);

		// Upgrade opencode to fixed v2.4.1 -> passes local check -> instantly releases prior quarantine
		const passedCanary = await checkChangedCli({
			harness: "opencode",
			fingerprint: { cliVersion: "2.4.1", cliBinarySha256: "sha-241-ok" },
			iduHome,
			check: async () => {
				canaryCount += 1;
				return report("2.4.1", "sha-241-ok", false);
			},
			onSafe: (ev) => {
				releaseHarnessQuarantines(ev.harness, { iduHome });
			},
		});
		assert.equal(canaryCount, 2);
		assert.equal(passedCanary?.checks[0]?.state, "ok");
		assert.equal(loadRemediations({ iduHome }).doc.versionQuarantines["opencode@2.4.0"], undefined);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("recordRunOutcomeForRemediations wires live post-run triggers (quota breaker, protocol quarantine + SHA auto-release, KM timeout, and --no-rules bypass)", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-live-hook-"));
	try {
		const sessionsDir = join(iduHome, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		const t0 = Date.parse("2026-12-08T02:00:00.000Z");

		// 1. --no-rules skips all remediation writes
		const skipped = recordRunOutcomeForRemediations(
			{
				runId: "r-skip",
				sessionId: "s-skip",
				request: { task: "t", profile: "consult-1" },
				profile: { harness: "claude", provider: "anthropic", model: "opus" },
				command: "claude",
				args: [],
				status: "failed",
				exitCode: 0,
				errorClass: "QUOTA_EXHAUSTED",
				failureOrigin: "provider_or_account",
				startedAt: new Date(t0).toISOString(),
				completedAt: new Date(t0).toISOString(),
				logPath: join(iduHome, "logs", "r-skip.log"),
			},
			{ iduHome, nowMs: t0, noRules: true },
		);
		assert.equal(skipped.updated, false);
		assert.deepEqual(loadRemediations({ iduHome, nowMs: t0 }).doc.accountBreakers, {});

		// 2. Live QUOTA_EXHAUSTED opens account-level breaker
		const quotaRes = recordRunOutcomeForRemediations(
			{
				runId: "r-quota",
				sessionId: "s-quota",
				request: { task: "t", profile: "consult-1" },
				profile: { harness: "claude", provider: "anthropic", model: "opus" },
				command: "claude",
				args: [],
				status: "failed",
				exitCode: 0,
				errorClass: "QUOTA_EXHAUSTED",
				failureOrigin: "provider_or_account",
				startedAt: new Date(t0).toISOString(),
				completedAt: new Date(t0).toISOString(),
				logPath: join(iduHome, "logs", "r-quota.log"),
			},
			{ iduHome, nowMs: t0 },
		);
		assert.equal(quotaRes.updated, true);
		assert.equal(quotaRes.actions[0].kind, "account_breaker_opened");
		assert.ok(loadRemediations({ iduHome, nowMs: t0 }).doc.accountBreakers["anthropic:claude-subscription"]);

		// 3. 3 protocol failures on opencode@2.4.0 trigger version quarantine, then healthy opencode@2.4.1 with new SHA auto-releases it
		for (let i = 1; i <= 2; i++) {
			writeFileSync(
				join(sessionsDir, `proto-${i}.json`),
				JSON.stringify({
					runId: `proto-${i}`,
					sessionId: `sp-${i}`,
					request: { task: "t", profile: "work-1" },
					profile: { harness: "opencode", provider: "nan", model: "deepseek-v4-flash" },
					status: "failed",
					exitCode: 0,
					errorClass: "MALFORMED_TOOL_CALL_TEXT",
					failureOrigin: "cli_protocol",
					cliVersion: "2.4.0",
					cliBinarySha256: "sha-240-bad",
					startedAt: new Date(t0 - i * 1000).toISOString(),
					completedAt: new Date(t0 - i * 1000).toISOString(),
				}),
				"utf8",
			);
		}
		const qRes = recordRunOutcomeForRemediations(
			{
				runId: "proto-3",
				sessionId: "sp-3",
				request: { task: "t", profile: "work-1" },
				profile: { harness: "opencode", provider: "nan", model: "deepseek-v4-flash" },
				command: "opencode",
				args: [],
				status: "failed",
				exitCode: 0,
				errorClass: "MALFORMED_TOOL_CALL_TEXT",
				failureOrigin: "cli_protocol",
				cliVersion: "2.4.0",
				cliBinarySha256: "sha-240-bad",
				startedAt: new Date(t0).toISOString(),
				completedAt: new Date(t0).toISOString(),
				logPath: join(iduHome, "logs", "proto-3.log"),
			},
			{ iduHome, nowMs: t0 },
		);
		assert.equal(qRes.actions.some((a) => a.kind === "version_quarantined"), true);
		assert.ok(loadRemediations({ iduHome, nowMs: t0 }).doc.versionQuarantines["opencode@2.4.0"]);

		const relRes = recordRunOutcomeForRemediations(
			{
				runId: "proto-ok-241",
				sessionId: "sp-ok",
				request: { task: "t", profile: "work-1" },
				profile: { harness: "opencode", provider: "nan", model: "deepseek-v4-flash" },
				command: "opencode",
				args: [],
				status: "completed",
				exitCode: 0,
				cliVersion: "2.4.1",
				cliBinarySha256: "sha-241-fixed",
				startedAt: new Date(t0 + 5000).toISOString(),
				completedAt: new Date(t0 + 5000).toISOString(),
				logPath: join(iduHome, "logs", "proto-ok.log"),
			},
			{ iduHome, nowMs: t0 + 5000 },
		);
		assert.equal(relRes.actions.some((a) => a.kind === "version_quarantine_released"), true);
		assert.equal(loadRemediations({ iduHome, nowMs: t0 + 5000 }).doc.versionQuarantines["opencode@2.4.0"], undefined);

		// 4. Timeout run with 5+ samples (3 censored) writes conservative 1.5x KM timeout override
		const seedRuns = [
			{ id: "km-1", status: "completed", elapsedMs: 40_000 },
			{ id: "km-2", status: "completed", elapsedMs: 60_000 },
			{ id: "km-3", status: "timeout", elapsedMs: 300_000 },
			{ id: "km-4", status: "timeout", elapsedMs: 300_000 },
		];
		for (const sr of seedRuns) {
			writeFileSync(
				join(sessionsDir, `${sr.id}.json`),
				JSON.stringify({
					runId: sr.id,
					sessionId: sr.id,
					request: { task: "t", profile: "work-2" },
					profile: { harness: "commandcode", timeoutMs: 300_000, hardCapMs: 1_800_000 },
					status: sr.status,
					elapsedMs: sr.elapsedMs,
					startedAt: new Date(t0 - 10_000).toISOString(),
					completedAt: new Date(t0 - 5_000).toISOString(),
				}),
				"utf8",
			);
		}
		const kmRes = recordRunOutcomeForRemediations(
			{
				runId: "km-5",
				sessionId: "km-5",
				request: { task: "t", profile: "work-2" },
				profile: { harness: "commandcode", timeoutMs: 300_000, hardCapMs: 1_800_000 },
				command: "cmdc",
				args: [],
				status: "timeout",
				exitCode: null,
				errorClass: "EXECUTION_TIMEOUT",
				failureOrigin: "timeout",
				elapsedMs: 300_000,
				startedAt: new Date(t0).toISOString(),
				completedAt: new Date(t0).toISOString(),
				logPath: join(iduHome, "logs", "km-5.log"),
			},
			{ iduHome, nowMs: t0 },
		);
		assert.equal(kmRes.actions.some((a) => a.kind === "timeout_override_updated"), true);
		assert.equal(loadRemediations({ iduHome, nowMs: t0 }).doc.timeoutOverrides["work-2"]?.timeoutMs, 450_000);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("an account is the provider that bills it, not the CLI that reaches it", () => {
	const key = (harness: string, model: string, provider?: string) => resolveAccountKey({ harness, model, provider });
	assert.equal(key("opencode", "opencode-go/kimi-k3.1-pro"), "opencode-go:default");
	assert.equal(key("opencode", "opencode/hy4-flash-free"), "opencode:default", "a spent OpenCode Go plan must not block the free models");
	assert.equal(key("pi", "deepseek/deepseek-v4.1-flash", "commandcode"), "commandcode:plan");
	assert.equal(key("commandcode", "deepseek/deepseek-v4.1-flash"), "commandcode:plan");
	assert.equal(key("commandcode", "openai/gpt-x"), "commandcode:plan");
	assert.equal(key("antigravity", "gemini-4-neon-xhigh"), "antigravity:gemini-models");
	assert.equal(key("opencode", "nan/some-model"), "nan:default");
	assert.equal(key("opencode", "commandcode/deepseek/x"), "commandcode:plan");
	assert.equal(key("opencode", "anthropic/claude-x"), "opencode/anthropic:default", "an account used through OpenCode is not Claude's own plan");
	assert.equal(key("opencode", "deepseek/x"), "opencode/deepseek:default");
	assert.equal(key("mcode", "some-model"), "mcode:default");
});

test("a weekly limit is remembered for hours; other quota failures keep the short backoff", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-weekly-"));
	const now = Date.parse("2026-12-10T15:32:00Z");
	const fail = (error: string, model: string) =>
		recordRunOutcomeForRemediations(
			{
				runId: "r", sessionId: "s", request: { task: "t", profile: "audit-5" }, profile: { harness: "opencode", model },
				command: "opencode", args: [], status: "failed", exitCode: 1, errorClass: "QUOTA_EXHAUSTED", error,
				startedAt: new Date(now).toISOString(), logPath: "x.log",
			},
			{ iduHome, nowMs: now, env: {} },
		).actions[0];
	try {
		const weekly = fail("OpenCode error: OpenCode Go weekly usage limit reached.", "opencode-go/kimi-k3.1-pro");
		assert.deepEqual(weekly, { kind: "account_breaker_opened", accountKey: "opencode-go:default", expiresAt: new Date(now + ACCOUNT_BREAKER_MAX_MS).toISOString() });
		const short = fail("429 too many requests", "acme/x");
		assert.deepEqual(short, { kind: "account_breaker_opened", accountKey: "opencode/acme:default", expiresAt: new Date(now + ACCOUNT_BREAKER_BACKOFF_MS[0]).toISOString() });
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a version quarantine opened for an account's limit stops no slot of that CLI", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-remed-account-"));
	try {
		const profile = { harness: "opencode" as const, model: "vercel/deepseek/deepseek-v4.1-flash-1214" };
		openVersionQuarantine({ harness: "opencode", cliVersion: "opencode v2.6.4", errorClass: "QUOTA_EXHAUSTED", reason: "OpenCode Go monthly usage limit reached.", iduHome });
		const free = evaluateRemediationsForDispatch({ profileName: "explore-3", profile, cliVersion: "opencode v2.6.4", baseTimeoutMs: 1000, iduHome });
		assert.equal(free.blockedBy, null);
		openVersionQuarantine({ harness: "opencode", cliVersion: "opencode v2.6.4", errorClass: "HARNESS_ERROR_ENVELOPE", reason: "broken output", iduHome });
		const broken = evaluateRemediationsForDispatch({ profileName: "explore-3", profile, cliVersion: "opencode v2.6.4", baseTimeoutMs: 1000, iduHome });
		assert.equal(broken.blockedBy?.kind, "version_quarantine", "a CLI that really breaks still waits");
		// An account's entry on the exact version does not hide a real quarantine of an unknown version.
		const home2 = mkdtempSync(join(tmpdir(), "idu-remed-account-"));
		try {
			openVersionQuarantine({ harness: "opencode", cliVersion: "opencode v2.6.4", errorClass: "QUOTA_EXHAUSTED", reason: "limit", iduHome: home2 });
			openVersionQuarantine({ harness: "opencode", cliVersion: "unknown", errorClass: "HARNESS_ERROR_ENVELOPE", reason: "broken", iduHome: home2 });
			const shadowed = evaluateRemediationsForDispatch({ profileName: "explore-3", profile, cliVersion: "opencode v2.6.4", baseTimeoutMs: 1000, iduHome: home2 });
			assert.equal(shadowed.blockedBy?.kind, "version_quarantine");
		} finally {
			rmSync(home2, { recursive: true, force: true });
		}
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a model the provider does not give waits alone: the rest of the provider, and the CLI with other providers, keep working", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-model-"));
	try {
		const t0 = Date.parse("2026-12-21T08:46:08.808Z");
		const dead = { harness: "opencode", model: "open-design-4be6/deepseek-v4.1-flash-1214" };
		const sibling = { harness: "opencode", model: "open-design-4be6/qwen-3.6-plus" };
		const otherProvider = { harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214" };
		assert.equal(resolveModelKey(dead), "opencode/open-design-4be6:default|model:deepseek-v4.1-flash-1214");
		assert.equal(resolveModelKey({ ...dead, model: `${dead.model}#max` }), resolveModelKey(dead), "the effort is not another model");
		const outcome = recordRunOutcomeForRemediations(
			{
				runId: "r-model",
				sessionId: "s-model",
				request: { task: "t", profile: "work-2" },
				profile: dead,
				command: "opencode",
				args: [],
				status: "failed",
				exitCode: 1,
				errorClass: "MODEL_NOT_IN_PLAN",
				failureOrigin: "provider_or_account",
				error: "OpenCode error: Model unavailable: open-design-4be6/deepseek-v4.1-flash-1214",
				cliVersion: "opencode v2.6.6",
				startedAt: new Date(t0).toISOString(),
				completedAt: new Date(t0).toISOString(),
				logPath: join(iduHome, "logs", "r-model.log"),
			},
			{ iduHome, nowMs: t0 },
		);
		assert.deepEqual(outcome.actions.map((action) => action.kind), ["account_breaker_opened"]);
		assert.deepEqual(Object.keys(loadRemediations({ iduHome, nowMs: t0 }).doc.versionQuarantines), [], "the CLI is not quarantined");
		const verdict = (profile: { harness: string; model: string }) =>
			evaluateRemediationsForDispatch({ profileName: "work-x", profile, cliVersion: "opencode v2.6.6", baseTimeoutMs: 1, iduHome, nowMs: t0 + 1000 }).blockedBy;
		assert.equal(verdict(dead)?.kind, "account_breaker");
		assert.equal(verdict(sibling), null, "another model of the same provider works");
		assert.equal(verdict(otherProvider), null, "the same CLI with another provider works");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a quarantine written for what the provider said of a model no longer stops the CLI; one for a real CLI failure still does", () => {
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-old-quarantine-"));
	try {
		const t0 = Date.parse("2026-12-21T08:46:08.808Z");
		const wrong = openVersionQuarantine({ harness: "opencode", cliVersion: "opencode v2.6.6", errorClass: "HARNESS_ERROR_ENVELOPE", reason: "OpenCode error: Model unavailable: open-design-4be6/deepseek-v4.1-flash-1214", iduHome, nowMs: t0 });
		assert.equal(quarantineStands(wrong), false);
		const profile = { harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214" };
		const verdict = () => evaluateRemediationsForDispatch({ profileName: "work-3", profile, cliVersion: "opencode v2.6.6", baseTimeoutMs: 1, iduHome, nowMs: t0 + 1000 }).blockedBy;
		assert.equal(verdict(), null);
		openVersionQuarantine({ harness: "opencode", cliVersion: "opencode v2.6.6", errorClass: "HARNESS_ERROR_ENVELOPE", reason: "Protocol error rate 100% (3/3) on opencode@opencode v2.6.6", iduHome, nowMs: t0 });
		assert.equal(verdict()?.kind, "version_quarantine");
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});

test("a model's key keeps its whole path, an explicit CLI failure stands whatever its text, and a bare 403 makes no model wait", () => {
	assert.notEqual(resolveModelKey({ harness: "pi", provider: "openrouter", model: "vendor-a/foo" }), resolveModelKey({ harness: "pi", provider: "openrouter", model: "vendor-b/foo" }));
	assert.equal(resolveModelKey({ harness: "pi", provider: "openrouter", model: "openrouter/vendor-a/foo#high" }), "openrouter:default|model:vendor-a/foo");
	assert.equal(resolveModelKey({ harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214" }), "opencode/vercel:default|model:deepseek/deepseek-v4.1-flash-1214");
	assert.equal(resolveModelKey({ harness: "claude", model: "opus" }), "anthropic:claude-subscription|model:opus");
	assert.equal(quarantineStands({ errorClass: "SPAWN_FAILED", reason: "spawn C:\\tools\\quota\\opencode.exe ENOENT" }), true);
	assert.equal(quarantineStands({ errorClass: "HARNESS_ERROR_ENVELOPE", reason: "OpenCode error: Model unavailable: x/y" }), false);
	assert.equal(namesModelProblem("OpenCode error: Model unavailable: x/y"), true);
	assert.equal(namesModelProblem("403 Forbidden: permission denied for this project"), false);
	assert.equal(namesModelProblem("403: feature not in your plan"), false, "a plan that lacks a feature is not a model");
	assert.equal(namesModelProblem("The model glm-5 is not in your plan"), true);
	const iduHome = mkdtempSync(join(tmpdir(), "idu-rem-bare-403-"));
	try {
		const t0 = Date.parse("2026-12-21T08:46:08.808Z");
		const outcome = recordRunOutcomeForRemediations(
			{
				runId: "r-403",
				sessionId: "s-403",
				request: { task: "t", profile: "work-1" },
				profile: { harness: "opencode", model: "opencode-go/glm-5" },
				command: "opencode",
				args: [],
				status: "failed",
				exitCode: 1,
				errorClass: "MODEL_NOT_IN_PLAN",
				failureOrigin: "provider_or_account",
				error: "403 Forbidden: permission denied for this project",
				startedAt: new Date(t0).toISOString(),
				completedAt: new Date(t0).toISOString(),
				logPath: join(iduHome, "logs", "r-403.log"),
			},
			{ iduHome, nowMs: t0 },
		);
		assert.deepEqual(outcome.actions, []);
	} finally {
		rmSync(iduHome, { recursive: true, force: true });
	}
});
