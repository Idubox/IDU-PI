import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	discoverRegisteredProviders,
	formatProviderQuotaReport,
	parseCommandCodeCreditsDetail,
	parseKimiUsagePayload,
	parseMinimaxRemainsPayload,
	parseOpenCodeGoUsagePayload,
	parseOpenRouterKeyPayload,
	parseVercelCreditsPayload,
	parseZaiQuotaPayload,
	PROVIDER_QUOTA_CACHE_TTL_MS,
	readProviderQuotaCacheIfFresh,
	readProviderQuotaReadings,
	summarizeDelegationTokens,
} from "../src/provider-quota.js";
import { idupiInfoPort } from "../src/poda/terminal/info.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";

const NOW = Date.parse("2026-12-21T16:30:00Z");

test("opencode-go: inverts used percent into remaining percent and parses rolling/weekly/monthly", () => {
	const reading = parseOpenCodeGoUsagePayload(
		{
			usage: {
				rolling: { status: "ok", percent: 15, resetsAt: "2026-12-21T20:00:00Z" },
				weekly: { status: "ok", percent: 42.5, resetsAt: "2026-12-25T10:00:00Z" },
				monthly: { status: "rate-limited", percent: 100, resetsAt: 1798761600 },
			},
		},
		NOW,
	);
	assert.equal(reading.provider, "opencode-go");
	assert.equal(reading.billingModel, "subscription");
	assert.equal(reading.unknownReason, null);
	assert.equal(reading.windows.length, 3);
	assert.equal(reading.windows[0]!.id, "5h");
	assert.equal(reading.windows[0]!.remainingPercent, 85);
	assert.equal(reading.windows[0]!.usedPercent, 15);
	assert.equal(reading.windows[1]!.id, "week");
	assert.equal(reading.windows[1]!.remainingPercent, 57.5);
	assert.equal(reading.windows[2]!.id, "month");
	assert.equal(reading.windows[2]!.remainingPercent, 0);
	assert.equal(reading.windows[2]!.status, "rate-limited");
	assert.ok(reading.windows[2]!.resetsAt);
});

test("opencode-go: payload without numeric percentages returns unknownReason", () => {
	const reading = parseOpenCodeGoUsagePayload({ usage: { rolling: { status: "ok" } } }, NOW);
	assert.equal(reading.windows.length, 0);
	assert.ok(reading.unknownReason);
});

test("openrouter: reads limits, spend windows, free tier requests, and drops key label", () => {
	const secretLabel = "sk-or-v1-should-never-appear-in-output";
	const reading = parseOpenRouterKeyPayload(
		{
			data: {
				label: secretLabel,
				is_free_tier: false,
				limit: 100,
				limit_remaining: 74.5,
				limit_reset: "monthly",
				usage: 25.5,
				usage_daily: 5.0,
				usage_weekly: 15.0,
				usage_monthly: 25.5,
				free_model_daily_requests: { limit: 1000, remaining: 988, used: 12 },
			},
		},
		NOW,
	);
	assert.equal(reading.provider, "openrouter");
	assert.equal(reading.billingModel, "api");
	assert.equal(reading.unknownReason, null);
	assert.equal(reading.balance?.unit, "usd");
	assert.equal(reading.balance?.remaining, 74.5);
	assert.equal(reading.balance?.limit, 100);
	assert.equal(reading.spend?.daily, 5);
	assert.equal(reading.spend?.weekly, 15);
	assert.equal(reading.spend?.monthly, 25.5);
	assert.equal(reading.windows[0]!.id, "monthly");
	assert.equal(reading.windows[0]!.remainingPercent, 74.5);
	assert.equal(reading.windows[1]!.id, "free-day");
	assert.equal(reading.windows[1]!.remainingPercent, 98.8);
	assert.ok(!JSON.stringify(reading).includes(secretLabel), "key label must never survive parsing");
});

test("openrouter: unlimited key with spend still produces valid reading", () => {
	const reading = parseOpenRouterKeyPayload(
		{
			data: {
				limit: null,
				limit_remaining: null,
				usage_daily: 0.25,
				usage_monthly: 4.5,
			},
		},
		NOW,
	);
	assert.equal(reading.unknownReason, null);
	assert.equal(reading.windows.length, 0);
	assert.equal(reading.spend?.daily, 0.25);
	assert.equal(reading.spend?.monthly, 4.5);
});

test("commandcode: reads window percentages and credit buckets without inventing missing caps", () => {
	const reading = parseCommandCodeCreditsDetail(
		{
			windowLimits: {
				fiveHour: { used: 3.5, cap: 14, resetAt: NOW + 3_600_000 },
				weekly: { used: 7, resetAt: NOW + 86_400_000 },
			},
			credits: {
				monthlyCredits: 36.3,
				purchasedCredits: 10,
				freeCredits: 0,
			},
		},
		NOW,
	);
	assert.equal(reading.unknownReason, null);
	assert.equal(reading.windows[0]!.remainingPercent, 75);
	assert.equal(reading.windows[1]!.remainingPercent, null);
	assert.equal(reading.balance?.unit, "credits");
	assert.equal(reading.balance?.remaining, 46.3);
	assert.match(reading.balance?.detail ?? "", /plan 36\.3/);
	assert.match(reading.balance?.detail ?? "", /comprados 10/);
});

test("discoverRegisteredProviders: deduplicates across auth stores and never returns secrets", () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-prov-disc-"));
	try {
		const opencodeDir = join(dir, ".local", "share", "opencode");
		const piDir = join(dir, ".pi", "agent");
		const cmdcDir = join(dir, ".commandcode");
		mkdirSync(opencodeDir, { recursive: true });
		mkdirSync(piDir, { recursive: true });
		mkdirSync(cmdcDir, { recursive: true });

		const secrets = ["sk-opencode-go-secret-123", "sk-or-v1-secret-456", "sk-groq-secret-789", "cmdc-secret-000"];
		writeFileSync(
			join(opencodeDir, "auth.json"),
			JSON.stringify({
				"opencode-go": { type: "api", key: secrets[0] },
				openrouter: { type: "api", key: secrets[1] },
				"kimi-for-coding": { type: "api", key: "kimi-secret-111" },
			}),
		);
		writeFileSync(
			join(piDir, "auth.json"),
			JSON.stringify({
				openrouter: { key: "duplicate-should-skip" },
				"kimi-coding": { key: "duplicate-kimi" },
				groq: secrets[2],
			}),
		);
		writeFileSync(join(cmdcDir, "auth.json"), JSON.stringify({ apiKey: secrets[3] }));

		const found = discoverRegisteredProviders({
			homeDir: dir,
			xdgDataHome: join(dir, ".local", "share"),
			xdgConfigHome: join(dir, ".config"),
		});
		const ids = found.map((p) => p.provider);
		assert.deepEqual(ids, ["commandcode", "kimi-coding", "opencode-go", "openrouter", "groq"]);
		assert.equal(found.find((p) => p.provider === "opencode-go")?.hasLiveReader, true);
		assert.equal(found.find((p) => p.provider === "kimi-coding")?.hasLiveReader, true);
		assert.equal(found.find((p) => p.provider === "groq")?.hasLiveReader, false);
		const serialized = JSON.stringify(found);
		for (const s of secrets) assert.ok(!serialized.includes(s), `secret leaked: ${s}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readProviderQuotaReadings: queries live endpoints, keeps unsupported providers visible, and caches cleanly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-prov-read-"));
	try {
		const opencodeDir = join(dir, ".local", "share", "opencode");
		mkdirSync(opencodeDir, { recursive: true });
		writeFileSync(
			join(opencodeDir, "auth.json"),
			JSON.stringify({
				"opencode-go": { type: "api", key: "sk-go-test-key-12345" },
				openrouter: { type: "api", key: "sk-or-test-key-12345" },
				groq: { type: "api", key: "sk-groq-test-key-12345" },
			}),
		);
		const cachePath = join(dir, "cache.json");
		const requestedUrls: string[] = [];
		const fakeFetch: typeof fetch = async (url) => {
			const target = String(url);
			requestedUrls.push(target);
			if (target.includes("opencode.ai/zen/go/v1/usage")) {
				return new Response(JSON.stringify({ usage: { rolling: { status: "ok", percent: 20, resetsAt: "2026-12-21T20:00:00Z" } } }), { status: 200 });
			}
			if (target.includes("openrouter.ai/api/v1/key")) {
				return new Response(JSON.stringify({ data: { label: "sk-or-prefix-leak", limit: 20, limit_remaining: 15, usage_daily: 1.25 } }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		};

		const first = await readProviderQuotaReadings({
			homeDir: dir,
			xdgDataHome: join(dir, ".local", "share"),
			xdgConfigHome: join(dir, ".config"),
			cachePath,
			now: NOW,
			fetchImpl: fakeFetch,
		});
		assert.equal(requestedUrls.length, 2);
		assert.equal(first.length, 3);
		assert.equal(first.find((r) => r.provider === "opencode-go")?.windows[0]?.remainingPercent, 80);
		assert.equal(first.find((r) => r.provider === "openrouter")?.balance?.remaining, 15);
		assert.match(first.find((r) => r.provider === "groq")?.unknownReason ?? "", /sin lector/);
		assert.ok(!JSON.stringify(first).includes("sk-or-prefix-leak"));

		// Second call within TTL uses cache without touching fetchImpl.
		const cached = readProviderQuotaCacheIfFresh(cachePath, NOW + 10_000, PROVIDER_QUOTA_CACHE_TTL_MS);
		assert.ok(cached);
		assert.equal(cached!.every((r) => r.stale), true);
		const second = await readProviderQuotaReadings({
			homeDir: dir,
			xdgDataHome: join(dir, ".local", "share"),
			xdgConfigHome: join(dir, ".config"),
			cachePath,
			now: NOW + 10_000,
			fetchImpl: async () => {
				throw new Error("should not call fetch on cache hit");
			},
		});
		assert.equal(second.length, 3);
		assert.equal(second[0]!.stale, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("summarizeDelegationTokens + formatProviderQuotaReport aggregates by harness and model", () => {
	const rec = (overrides: Partial<PodaDelegationRecord>): PodaDelegationRecord => ({
		v: 1,
		at: new Date(NOW - 3_600_000).toISOString(),
		kind: "run",
		parent: "t1:1",
		asked: "work-1",
		slot: "work-1",
		words: [],
		needHash: "abc",
		files: 0,
		labels: [],
		harness: "opencode",
		model: "deepseek-v4.1",
		tokens: { input: 1000, output: 200 },
		...overrides,
	});
	const summary = summarizeDelegationTokens(
		[
			rec({}),
			rec({ at: new Date(NOW - 3 * 86_400_000).toISOString(), tokens: { input: 4000, output: 1000 } }),
			rec({ harness: "antigravity", model: "gemini-helium-high", tokens: { input: 2000, output: 500 } }),
			rec({ kind: "held", harness: "opencode", tokens: { input: 99999, output: 99999 } }),
		],
		NOW,
	);
	assert.equal(summary.totalRuns, 3);
	assert.equal(summary.totalInput, 7000);
	assert.equal(summary.totalOutput, 1700);
	assert.equal(summary.totalTokens, 8700);
	assert.equal(summary.last24hRuns, 2);
	assert.equal(summary.last24hTokens, 3700);
	assert.equal(summary.byModel[0]!.harness, "opencode");
	assert.equal(summary.byModel[0]!.total, 6200);

	const lines = formatProviderQuotaReport(
		[parseOpenCodeGoUsagePayload({ usage: { rolling: { status: "ok", percent: 25, resetsAt: "2026-12-21T18:30:00Z" } } }, NOW)],
		summary,
		NOW,
	);
	const joined = lines.join("\n");
	assert.match(joined, /PROVEEDORES CON CLAVE/);
	assert.match(joined, /OpenCode Go/);
	assert.match(joined, /5h 75 %/);
	assert.match(joined, /TOKENS USADOS \(delegaciones PODA\)/);
	assert.match(joined, /opencode · deepseek-v4\.1/);
	assert.match(joined, /8\.7k tok/);
});

test("readProviderQuotaReadings: falls back to next auth store key on HTTP 401 and labels rejection clearly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-prov-401-"));
	try {
		const opencodeDir = join(dir, ".local", "share", "opencode");
		const piDir = join(dir, ".pi", "agent");
		mkdirSync(opencodeDir, { recursive: true });
		mkdirSync(piDir, { recursive: true });
		writeFileSync(join(opencodeDir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "stale-key-12345" }, openrouter: { type: "api", key: "bad-or-key-12345" } }));
		writeFileSync(join(piDir, "auth.json"), JSON.stringify({ "opencode-go": { key: "fresh-key-12345" } }));
		const seen: string[] = [];
		const readings = await readProviderQuotaReadings({
			homeDir: dir,
			xdgDataHome: join(dir, ".local", "share"),
			xdgConfigHome: join(dir, ".config"),
			cachePath: join(dir, "cache.json"),
			fresh: true,
			now: NOW,
			fetchImpl: async (url, init) => {
				const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
				seen.push(`${String(url)}|${auth}`);
				if (auth.includes("fresh-key-12345")) {
					return new Response(JSON.stringify({ usage: { rolling: { status: "ok", percent: 10, resetsAt: "2026-12-21T20:00:00Z" } } }), { status: 200 });
				}
				return new Response("unauthorized", { status: 401 });
			},
		});
		const go = readings.find((r) => r.provider === "opencode-go")!;
		assert.equal(go.unknownReason, null);
		assert.equal(go.source, "pi-auth");
		assert.equal(go.windows[0]?.remainingPercent, 90);
		const or = readings.find((r) => r.provider === "openrouter")!;
		assert.match(or.unknownReason ?? "", /clave rechazada o sin permisos \(HTTP 401\)/);
		assert.equal(seen.length, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("minimax, kimi, zai, and vercel: parse active quotas and inactive plans cleanly", () => {
	const mmActive = parseMinimaxRemainsPayload(
		{ base_resp: { status_code: 0 }, model_remains: [{ model_name: "MiniMax-M2", current_interval_total_count: 100, current_interval_usage_count: 65, end_time: NOW + 3_600_000 }] },
		NOW,
		"minimax-coding-plan",
	);
	assert.equal(mmActive.unknownReason, null);
	assert.equal(mmActive.windows[0]?.remainingPercent, 65);
	const mmInactive = parseMinimaxRemainsPayload(
		{ base_resp: { status_code: 2062, status_msg: "no active token plan subscription" }, model_remains: [] },
		NOW,
	);
	assert.equal(mmInactive.unknownReason, "sin plan activo");

	const kimiActive = parseKimiUsagePayload(
		{ usage: { limit: 1000, remaining: 750, resetTime: "2026-12-28T00:00:00Z" }, limits: [{ detail: { limit: 100, remaining: 80, resetTime: "2026-12-21T22:00:00Z" } }] },
		NOW,
	);
	assert.equal(kimiActive.unknownReason, null);
	assert.equal(kimiActive.windows.find((w) => w.id === "week")?.remainingPercent, 75);
	assert.equal(kimiActive.windows.find((w) => w.id === "5h")?.remainingPercent, 80);
	assert.equal(parseKimiUsagePayload({}, NOW).unknownReason, "sin plan activo");

	const zaiActive = parseZaiQuotaPayload(
		{ success: true, data: { limits: [{ type: "TOKENS_LIMIT", percentage: 25, nextResetTime: NOW + 7_200_000 }, { type: "TIME_LIMIT", percentage: 10 }] } },
		NOW,
	);
	assert.equal(zaiActive.unknownReason, null);
	assert.equal(zaiActive.windows.find((w) => w.id === "5h")?.remainingPercent, 75);
	assert.equal(zaiActive.windows.find((w) => w.id === "week")?.remainingPercent, 90);
	assert.equal(parseZaiQuotaPayload({ success: false, msg: "no active coding plan" }, NOW).unknownReason, "no active coding plan");

	const vercel = parseVercelCreditsPayload({ balance: "12.50", total_used: "3.25" }, NOW);
	assert.equal(vercel.unknownReason, null);
	assert.equal(vercel.balance?.unit, "usd");
	assert.equal(vercel.balance?.remaining, 12.5);
	assert.equal(vercel.spend?.total, 3.25);

	const vercelPass = parseVercelCreditsPayload(
		{
			balance: "5",
			total_used: "0.0745",
			token_pass: {
				granted: "5",
				remaining: "4.9255",
				resets_at: "2027-01-19T08:00:00.000Z",
				window: { limit: "1", used: "0.25", resets_at: "2026-12-21T23:00:00.000Z" },
			},
		},
		NOW,
		"opencode-db",
	);
	assert.equal(vercelPass.source, "opencode-db");
	assert.equal(vercelPass.balance?.remaining, 4.9255);
	assert.equal(vercelPass.balance?.limit, 5);
	assert.equal(vercelPass.windows[0]?.id, "5h");
	assert.equal(vercelPass.windows[0]?.remainingPercent, 75);
});

test("readProviderQuotaReadings: prefers active opencode.db SQLite credentials over stale auth.json", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-prov-sqlite-"));
	try {
		const opencodeDir = join(dir, ".local", "share", "opencode");
		mkdirSync(opencodeDir, { recursive: true });
		const req = createRequire(import.meta.url);
		const { DatabaseSync } = req("node:sqlite") as {
			DatabaseSync: new (p: string) => { exec: (sql: string) => void; prepare: (sql: string) => { run: (...args: unknown[]) => void }; close: () => void };
		};
		const db = new DatabaseSync(join(opencodeDir, "opencode.db"));
		db.exec("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, active INTEGER, time_updated INTEGER)");
		const ins = db.prepare("INSERT INTO credential (id, integration_id, label, value, active, time_updated) VALUES (?, ?, ?, ?, ?, ?)");
		ins.run("c1", "opencode-go", "Expired", JSON.stringify({ type: "api", key: "expired-db-key-0000" }), 0, 100);
		ins.run("c2", "opencode-go", "Active", JSON.stringify({ type: "api", key: "active-db-go-key-11" }), 1, 200);
		ins.run("c3", "vercel", "Vercel", JSON.stringify({ type: "key", key: "active-db-vc-key-22" }), 1, 200);
		ins.run("c4", "opencode", "Default", JSON.stringify({ type: "oauth", access: "st_skip_me_333333" }), 1, 200);
		db.close();
		writeFileSync(join(opencodeDir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "stale-json-key-9999" } }));

		const auths: string[] = [];
		const readings = await readProviderQuotaReadings({
			homeDir: dir,
			xdgDataHome: join(dir, ".local", "share"),
			xdgConfigHome: join(dir, ".config"),
			cachePath: join(dir, "cache.json"),
			fresh: true,
			now: NOW,
			fetchImpl: async (url, init) => {
				const headers = (init?.headers as Record<string, string>) ?? {};
				auths.push(`${String(url)}|${headers.Authorization ?? ""}|${headers["User-Agent"] ?? ""}`);
				if (String(url).includes("opencode.ai/zen/go/v1/usage")) {
					if (headers.Authorization?.includes("active-db-go-key-11")) {
						return new Response(JSON.stringify({ usage: { rolling: { status: "ok", percent: 0 }, monthly: { status: "rate-limited", percent: 100 } } }), { status: 200 });
					}
					return new Response(JSON.stringify({ error: { code: "api_key_expired" } }), { status: 401 });
				}
				if (String(url).includes("ai-gateway.vercel.sh/v1/credits")) {
					return new Response(JSON.stringify({ balance: "5", total_used: "0.1", token_pass: { granted: "5", remaining: "4.9", window: { limit: "1", used: "0.1" } } }), { status: 200 });
				}
				return new Response("not found", { status: 404 });
			},
		});
		const go = readings.find((r) => r.provider === "opencode-go")!;
		assert.equal(go.source, "opencode-db");
		assert.equal(go.unknownReason, null);
		assert.equal(go.windows.find((w) => w.id === "month")?.remainingPercent, 0);
		assert.equal(go.windows.find((w) => w.id === "month")?.status, "rate-limited");
		const vc = readings.find((r) => r.provider === "vercel")!;
		assert.equal(vc.source, "opencode-db");
		assert.equal(vc.balance?.remaining, 4.9);
		assert.equal(vc.windows[0]?.remainingPercent, 90);
		assert.ok(auths.some((a) => a.includes("active-db-go-key-11") && a.endsWith("|opencode/1.0")));
		assert.ok(!JSON.stringify(readings).includes("active-db-go-key-11"));
		assert.ok(!readings.some((r) => r.provider === "opencode"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("idupiInfoPort().quota combines CLI quotas, provider readings, and PODA token totals", async () => {
	const port = idupiInfoPort({
		readCliQuotas: async () => [
			{
				source: "codex",
				harness: "codex",
				billingModel: "plan",
				plan: "plus",
				meters: { plan: { id: "plan", label: "plan", windows: { "5h": { remainingPercent: 80, resetsAt: null, resetsInSeconds: null, windowSeconds: null } } } },
				capturedAt: new Date(NOW).toISOString(),
				stale: false,
				unknownReason: null,
			},
		],
		readProviderQuotas: async () => [
			parseOpenRouterKeyPayload({ data: { limit: 10, limit_remaining: 7.5, usage_daily: 0.5 } }, NOW),
		],
		readDelegations: () => [
			{
				v: 1,
				at: new Date(NOW - 60_000).toISOString(),
				kind: "run",
				parent: "p1:1",
				asked: "work-1",
				slot: "work-1",
				words: [],
				needHash: "h1",
				files: 1,
				labels: [],
				harness: "commandcode",
				model: "claude-sonnet",
				tokens: { input: 5000, output: 1500 },
			},
		],
	});
	const lines = await port.quota();
	const out = lines.join("\n");
	assert.match(out, /CUOTAS POR CLI/);
	assert.match(out, /codex\s+5h 80 %/);
	assert.match(out, /PROVEEDORES CON CLAVE/);
	assert.match(out, /OpenRouter.*saldo \$7\.50 \/ \$10\.00/);
	assert.match(out, /TOKENS USADOS \(delegaciones PODA\)/);
	assert.match(out, /commandcode · claude-sonnet/);
});
