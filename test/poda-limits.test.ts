import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IduProfile, QuotaSnapshot } from "../src/types.js";
import {
	accountOfAgent,
	accountOfOrchestrator,
	checkAccountLimit,
	limitAccountOf,
	measureDelegation,
	planOf,
	quotaAccountLines,
	quotaLimitsPath,
	quotaLimitsReport,
	quotaSamplesPath,
	readQuotaLimits,
	readQuotaSamples,
	recordQuotaSample,
	sampleStats,
	updateQuotaLimit,
	type QuotaReaderDeps,
} from "../src/poda/terminal/limits.js";
import { callDelegateTool, PODA_DO_TOOL, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { PodaConversation, type PodaConversationDeps } from "../src/poda/terminal/conversation.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";

const tempRoot = (t: { after: (fn: () => void) => void }): string => {
	const dir = mkdtempSync(join(tmpdir(), "poda-limits-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const snapshot = (harness: string, plan: string | null, fiveHour: number | null, week: number | null = 50, resetsAt = "2026-12-21T23:00:00Z", capturedAt = new Date().toISOString()): QuotaSnapshot => ({
	source: harness,
	harness,
	billingModel: "plan",
	plan,
	capturedAt,
	stale: false,
	unknownReason: null,
	meters: {
		plan: {
			id: "plan",
			label: plan ?? harness,
			windows: {
				"5h": { remainingPercent: fiveHour, resetsAt, resetsInSeconds: 18_000, windowSeconds: 18_000 },
				week: { remainingPercent: week, resetsAt, resetsInSeconds: 604_800, windowSeconds: 604_800 },
			},
		},
	},
});

const sequenceReader = (values: Record<string, readonly (number | null)[]>, plans: Record<string, string | null> = {}) => {
	const next = new Map<string, number>();
	return async (account: string, _fresh: boolean, _now: number): Promise<QuotaSnapshot | null> => {
		const list = values[account] ?? [null];
		const index = next.get(account) ?? 0;
		next.set(account, index + 1);
		const value = list[Math.min(index, list.length - 1)] ?? null;
		return value === null ? null : snapshot(account, plans[account] ?? null, value);
	};
};

test("limits: /limite stores an atomic ceiling in IDU_HOME/poda and clears it with no", (t) => {
	const root = tempRoot(t);
	const path = quotaLimitsPath(root);
	assert.equal(readQuotaLimits(path).claude, undefined);
	assert.equal(updateQuotaLimit("claude", 20, path).ok, true);
	assert.equal(readFileSync(path, "utf8"), `${JSON.stringify({ version: 1, limits: { claude: 20 } }, null, 2)}`);
	assert.deepEqual(readdirSync(join(root, "poda")), ["limits.json"], "no temporary file is left behind");
	assert.equal(updateQuotaLimit("claude", null, path).ok, true);
	assert.deepEqual(readQuotaLimits(path), {});
	assert.equal(updateQuotaLimit("desconocida", 20, path).ok, false);
	assert.equal(updateQuotaLimit("claude", 0, path).ok, false);
	assert.equal(updateQuotaLimit("claude", 101, path).ok, false);
	assert.equal(limitAccountOf("agy"), "antigravity");
	assert.equal(limitAccountOf("cmdc"), "commandcode");
	assert.equal(limitAccountOf("opencode"), null);
});

test("limits: plan is only the name the reader states, or unknown, never guessed from consumption", () => {
	const explicit = snapshot("claude", "pro", 80);
	assert.equal(planOf("claude", explicit, { readQuota: async () => explicit }), "pro");
	assert.equal(planOf("claude", snapshot("claude", null, 80), { readQuota: async () => explicit }), null);
	assert.equal(planOf("codex", snapshot("codex", "plus", 90), { readQuota: async () => explicit }), "plus");
	assert.equal(accountOfAgent({ harness: "claude", model: "sonnet" }), "claude");
	assert.equal(accountOfAgent({ harness: "codex", model: "gpt" }), "codex");
	assert.equal(accountOfAgent({ harness: "opencode", model: "opencode/flash" }), null);
	assert.equal(accountOfAgent({ harness: "custom", model: "", account: "claude" }), "claude");
	assert.equal(accountOfOrchestrator("claude", "sonnet"), "claude");
	assert.equal(accountOfOrchestrator("opencode", "opencode/flash"), null);
});

test("limits: /limite report shows plan, remaining windows, ceiling and the median after three cases", async (t) => {
	const root = tempRoot(t);
	const deps: QuotaReaderDeps = {
		home: root,
		readQuota: sequenceReader({ claude: [88, 80], codex: [90, 70] }, { claude: "pro", codex: "plus" }),
	};
	updateQuotaLimit("claude", 20, quotaLimitsPath(root));
	recordQuotaSample({ slot: "work-1", account: "claude", window: "5h", deltaPercent: 2 }, quotaSamplesPath(root));
	recordQuotaSample({ slot: "work-1", account: "claude", window: "5h", deltaPercent: 4 }, quotaSamplesPath(root));
	recordQuotaSample({ slot: "work-1", account: "claude", window: "5h", deltaPercent: 6 }, quotaSamplesPath(root));
	recordQuotaSample({ slot: "explore-1", account: "claude", window: "5h", deltaPercent: 1 }, quotaSamplesPath(root));
	recordQuotaSample({ slot: "explore-1", account: "claude", window: "5h", deltaPercent: 3 }, quotaSamplesPath(root));
	const report = await quotaLimitsReport({
		agents: [
			{ slot: "work-1", harness: "claude", model: "sonnet" },
			{ slot: "explore-1", harness: "claude", model: "sonnet" },
			{ slot: "work-2", harness: "codex", model: "gpt-5" },
		],
		deps,
	});
	assert.match(report, /claude\s+plan pro · 5h 88% · week 50% · máximo 20% de ventana corta por turno/);
	assert.match(report, /codex\s+plan plus · 5h 90% · week 50% · sin máximo/);
	assert.match(report, /work-1\s+~4\.0 %\/ejecución \(mediana de 3 casos, aproximado\)/);
	assert.match(report, /incluye lo que gasta el orquestador/i);
	assert.doesNotMatch(report, /explore-1\s+~.*mediana/, "two cases are not enough for a median");
	const samples = readQuotaSamples(quotaSamplesPath(root));
	assert.deepEqual(sampleStats(samples, "work-1", { account: "claude" }), { cases: 3, medianPercent: 4 });
});

test("limits: the idu_do listing adds one brief line per measurable account and marks shared slots", async (t) => {
	const root = tempRoot(t);
	updateQuotaLimit("claude", 20, quotaLimitsPath(root));
	const agents: readonly PodaAgentInfo[] = [
		{ slot: "work-1", harness: "claude", model: "sonnet", effort: null, role: "Trabajo", canWrite: true, account: "claude" },
		{ slot: "explore-1", harness: "claude", model: "haiku", effort: null, role: "Exploración", canWrite: false, account: "claude" },
		{ slot: "work-2", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true, account: "codex" },
		{ slot: "work-3", harness: "opencode", model: "opencode/flash-free", effort: null, role: "Trabajo", canWrite: true },
	];
	const lines = await quotaAccountLines(agents, {
		orchestratorAccount: "claude",
		deps: { home: root, readQuota: sequenceReader({ claude: [88], codex: [70] }, { claude: "pro", codex: "plus" }) },
	});
	assert.deepEqual(lines, [
		"Account claude · plan pro · 5h 88% · week 50% · max 20%/turn · same account as orchestrator: work-1, explore-1",
		"Account codex · plan plus · 5h 70% · week 50%",
	]);
	const tool = await callDelegateTool({}, { port: { list: () => agents, send: () => assert.fail("listing starts no agent") }, workingDir: root, clean: true, orchestratorAccount: "claude", limits: { home: root, readQuota: sequenceReader({ claude: [88], codex: [70] }, { claude: "pro", codex: "plus" }) } });
	const listed = tool.content[0]!.text;
	assert.match(listed, /Account claude · plan pro · 5h 88%.*same account as orchestrator: work-1, explore-1/);
	assert.match(listed, /Account codex · plan plus/);
	assert.equal(JSON.stringify(PODA_DO_TOOL.inputSchema).includes("account"), false, "the idu_do schema is not widened");
});

function delegatingSetup(t: { after: (fn: () => void) => void }, opts: {
	readonly limits: Readonly<Record<string, number>>;
	readonly values: Record<string, readonly (number | null)[]>;
	readonly plans?: Record<string, string | null>;
	readonly namedSlots?: readonly string[];
	readonly readQuota?: QuotaReaderDeps["readQuota"];
}) {
	const root = tempRoot(t);
	for (const [account, max] of Object.entries(opts.limits)) updateQuotaLimit(account, max, quotaLimitsPath(root));
	const agents: readonly PodaAgentInfo[] = [
		{ slot: "work-1", harness: "claude", model: "sonnet", effort: null, role: "Trabajo", canWrite: true, account: "claude" },
		{ slot: "work-2", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true, account: "codex" },
		{ slot: "explore-1", harness: "claude", model: "haiku", effort: null, role: "Exploración", canWrite: false, account: "claude" },
	];
	const sent: string[] = [];
	let cancelled = 0;
	const port: PodaAgentPort = {
		list: () => agents,
		send: ({ slot }): PodaAgentCall => {
			sent.push(slot);
			const reply: PodaAgentReply = { ok: true, text: `done by ${slot}`, slot, harness: agents.find((agent) => agent.slot === slot)!.harness, model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], runId: `IDU-${sent.length}` };
			return { cancel: () => void (cancelled += 1), done: Promise.resolve(reply) };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: root,
		clean: false,
		started: { count: 0 },
		active: new Set(),
		busy: new Map(),
		answered: new Map(),
		accountSpend: new Map(),
		orchestratorAccount: "claude",
		limits: { home: root, readQuota: opts.readQuota ?? sequenceReader(opts.values, opts.plans ?? { claude: "pro", codex: "plus" }) },
		...(opts.namedSlots ? { namedSlots: opts.namedSlots } : {}),
	};
	return { root, options, sent, cancels: () => cancelled };
}

const say = (result: { content: readonly { text: string }[] }): string => result.content[0]!.text;

test("limits: a delegation is measured before and after, and once the turn ceiling is reached the next one is refused before starting", async (t) => {
	const { root, options, sent, cancels } = delegatingSetup(t, {
		limits: { claude: 20 },
		values: { claude: [90, 70, 50] },
	});
	const first = await callDelegateTool({ need: "haz una cosa", agent: "work-1" }, options);
	assert.equal(first.isError, undefined);
	assert.equal(sent.length, 1);
	const samples = readQuotaSamples(quotaSamplesPath(root));
	assert.equal(samples.length, 1);
	assert.deepEqual([samples[0]!.slot, samples[0]!.account, samples[0]!.window, samples[0]!.deltaPercent, samples[0]!.approximate], ["work-1", "claude", "5h", 20, true]);
	const second = await callDelegateTool({ need: "otra cosa", agent: "explore-1" }, options);
	assert.equal(second.isError, true);
	assert.equal(sent.length, 1, "the refused delegation launches nothing");
	assert.equal(cancels(), 0, "nothing in flight is cut");
	assert.match(say(second), /claude already used ~40% of its short quota window this turn \(limit 20%\/turn\); not starting explore-1\. Use work-2 on another account instead\./);
});

test("limits: no ceiling blocks nothing, and a named slot is allowed past its account ceiling", async (t) => {
	const none = delegatingSetup(t, { limits: {}, values: { claude: [90, 80, 70, 60] } });
	assert.equal((await callDelegateTool({ need: "a", agent: "work-1" }, none.options)).isError, undefined);
	assert.equal((await callDelegateTool({ need: "b", agent: "work-1" }, none.options)).isError, undefined);
	assert.equal(none.sent.length, 2);

	const named = delegatingSetup(t, { limits: { claude: 20 }, values: { claude: [90, 70, 60, 50] }, namedSlots: ["explore-1"] });
	assert.equal((await callDelegateTool({ need: "a", agent: "work-1" }, named.options)).isError, undefined);
	const allowed = await callDelegateTool({ need: "b", agent: "explore-1" }, named.options);
	assert.equal(allowed.isError, undefined, "the user named this slot in the turn message");
	assert.equal(named.sent.length, 2);
});

test("limits: when quota cannot be read, the ceiling does not block and says so", async (t) => {
	const { options, sent } = delegatingSetup(t, { limits: { claude: 20 }, values: { claude: [null] } });
	const first = await callDelegateTool({ need: "a", agent: "work-1" }, options);
	assert.equal(first.isError, undefined);
	assert.match(say(first), /PODA: claude quota could not be read; the 20%\/turn limit was not enforced\./);
	const second = await callDelegateTool({ need: "b", agent: "explore-1" }, options);
	assert.equal(second.isError, undefined);
	assert.equal(sent.length, 2);
});

test("limits: /limite is a conversation command that shows the report and sets or clears an account ceiling", async (t) => {
	const root = tempRoot(t);
	const agents: readonly PodaAgentInfo[] = [{ slot: "work-1", harness: "claude", model: "sonnet", effort: null, role: "Trabajo", canWrite: true, account: "claude" }];
	const readQuota = sequenceReader({ claude: [88] }, { claude: "pro" });
	const info: PodaInfoPort = {
		status: async () => [],
		sessions: () => [],
		quota: async () => [],
		runs: () => [],
		runOutput: () => ({ status: "completed", text: "" }),
		stopRuns: async () => [],
		changes: async () => [],
		diff: async () => "",
		list: async () => "",
		copy: async () => true,
		cliSessions: () => [],
		sessionTail: () => [],
	};
	let state: PodaChatState;
	const host = {
		chat: () => state,
		setChat: (change: Partial<PodaChatState>) => {
			state = { ...state, ...change };
		},
		notify: () => {},
		openMissions: () => {},
		openKeys: () => {},
		quit: () => {},
	};
	const deps: PodaConversationDeps = {
		agents: { list: () => agents, send: () => assert.fail("no agent") },
		orchestrator: { clis: () => [{ name: "claude", available: true, clean: true }], send: () => assert.fail("no turn") },
		info,
		workingDir: root,
		branch: null,
		isSecret: () => false,
		guardOk: () => true,
		limits: { home: root, readQuota },
	};
	const conversation = new PodaConversation(host, deps);
	state = conversation.initialChat();
	const run = async (text: string): Promise<string> => {
		state = { ...state, editor: { text, cursor: Array.from(text).length } };
		conversation.press(undefined, { name: "return" });
		for (let tries = 0; tries < 20; tries++) await new Promise((resume) => setImmediate(resume));
		return state.entries.at(-1)!.text;
	};
	assert.match(await run("/limite"), /LÍMITE POR TURNO[\s\S]*claude\s+plan pro · 5h 88%/);
	assert.match(await run("/limite claude 20"), /Límite de claude: 20% de la ventana corta por turno\./);
	assert.equal(readQuotaLimits(quotaLimitsPath(root)).claude, 20);
	assert.match(await run("/limite claude no"), /Límite de claude quitado\./);
	assert.equal(readQuotaLimits(quotaLimitsPath(root)).claude, undefined);
});

test("limits: measurement ignores a reset in between and does not invent a delta", async (t) => {
	const root = tempRoot(t);
	let call = 0;
	const deps: QuotaReaderDeps = {
		home: root,
		readQuota: async (account, _fresh, _now) => {
			call += 1;
			return snapshot(account, "pro", call === 1 ? 95 : 80, 50, call === 1 ? "2026-12-21T23:06:00Z" : "2026-12-21T23:00:00Z");
		},
	};
	const spend = new Map<string, number>();
	const delta = await measureDelegation({ slot: "work-1", account: "claude", before: snapshot("claude", "pro", 80), deps, accountSpend: spend });
	assert.equal(delta, null);
	assert.equal(readQuotaSamples(quotaSamplesPath(root)).length, 0);
	assert.equal(spend.get("claude"), undefined);
	assert.deepEqual(readProfilesShape(), undefined);
});

const waitFor = async (predicate: () => boolean, ms = 3_000): Promise<void> => {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > until) throw new Error("wait timed out");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
};

test("limits: turn spend is the start-to-current quota difference and reads fresh when a ceiling exists", async (t) => {
	const freshCalls: boolean[] = [];
	const reader = sequenceReader({ claude: [90, 80, 60] }, { claude: "pro" });
	const { options } = delegatingSetup(t, {
		limits: { claude: 25 },
		values: {},
		readQuota: async (account, fresh, now) => {
			if (account === "claude") freshCalls.push(fresh);
			return reader(account, fresh, now);
		},
	});
	const first = await callDelegateTool({ need: "a", agent: "work-1" }, options);
	assert.equal(first.isError, undefined);
	assert.ok(freshCalls.length > 0 && freshCalls.every(Boolean), "fresh reading before deciding with a ceiling");
	const second = await callDelegateTool({ need: "b", agent: "explore-1" }, options);
	assert.equal(second.isError, true);
	// Start of turn 90, current 60: 30 points (10 from the measured run plus the rest of the drop, orchestrator included).
	assert.match(say(second), /claude already used ~30% of its short quota window this turn \(limit 25%\/turn\)/);
});

test("limits: a delegation already running on the account adds its median, or blocks a second one without a median", async (t) => {
	const setup = delegatingSetup(t, { limits: { claude: 20 }, values: { claude: [90, 90, 90] } });
	const agents = setup.options.port.list(setup.root);
	let firstResolve: ((reply: PodaAgentReply) => void) | null = null;
	let calls = 0;
	const pendingOptions = {
		...setup.options,
		port: {
			list: () => agents,
			send: ({ slot }: { slot: string }): PodaAgentCall => {
				calls += 1;
				const reply: PodaAgentReply = { ok: true, text: "done", slot, harness: "claude", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], runId: `IDU-${calls}` };
				return calls === 1
					? { cancel: () => {}, done: new Promise<PodaAgentReply>((resolve) => void (firstResolve = resolve)) }
					: { cancel: () => {}, done: Promise.resolve(reply) };
			},
		},
	};
	const running = callDelegateTool({ need: "a", agent: "work-1" }, pendingOptions);
	await waitFor(() => calls === 1);
	const second = await callDelegateTool({ need: "b", agent: "explore-1" }, pendingOptions);
	assert.equal(second.isError, true);
	assert.match(say(second), /no median.*only one delegation at a time/i);
	assert.equal(calls, 1);
	firstResolve!({ ok: true, text: "done", slot: "work-1", harness: "claude", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], runId: "IDU-1" });
	await running;

	const withMedian = delegatingSetup(t, { limits: { claude: 10 }, values: { claude: [90, 90, 90] } });
	for (const delta of [15, 15, 15]) recordQuotaSample({ slot: "work-1", account: "claude", window: "5h", deltaPercent: delta }, quotaSamplesPath(withMedian.root));
	const medianAgents = withMedian.options.port.list(withMedian.root);
	let medianResolve: ((reply: PodaAgentReply) => void) | null = null;
	let medianCalls = 0;
	const medianOptions = {
		...withMedian.options,
		port: {
			list: () => medianAgents,
			send: ({ slot }: { slot: string }): PodaAgentCall => {
				medianCalls += 1;
				const reply: PodaAgentReply = { ok: true, text: "done", slot, harness: "claude", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], runId: `IDU-${medianCalls}` };
				return medianCalls === 1
					? { cancel: () => {}, done: new Promise<PodaAgentReply>((resolve) => void (medianResolve = resolve)) }
					: { cancel: () => {}, done: Promise.resolve(reply) };
			},
		},
	};
	const runningMedian = callDelegateTool({ need: "a", agent: "work-1" }, medianOptions);
	await waitFor(() => medianCalls === 1);
	const blockedByMedian = await callDelegateTool({ need: "b", agent: "explore-1" }, medianOptions);
	assert.equal(blockedByMedian.isError, true);
	assert.match(say(blockedByMedian), /already used ~15% of its short quota window this turn \(limit 10%\/turn\)/);
	medianResolve!({ ok: true, text: "done", slot: "work-1", harness: "claude", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], runId: "IDU-1" });
	await runningMedian;
});

test("limits: a long delegation keeps its fresh-at-start reading and rejects one already old at start", async (t) => {
	const fixedNow = Date.parse("2026-12-22T12:00:00Z");
	const afterSnapshot = (account: string): QuotaSnapshot => snapshot(account, "pro", 70, 50, "2026-12-22T17:00:00Z", new Date(fixedNow).toISOString());
	const root = tempRoot(t);
	const deps: QuotaReaderDeps = { home: root, now: () => fixedNow, readQuota: async (account) => afterSnapshot(account) };
	const before = snapshot("claude", "pro", 80, 50, "2026-12-22T17:00:00Z", new Date(fixedNow - 120_000).toISOString());
	const spend = new Map<string, number>();
	const delta = await measureDelegation({ slot: "work-1", account: "claude", before, deps, accountSpend: spend, startedAt: fixedNow - 110_000 });
	assert.equal(delta, 10);
	assert.equal(readQuotaSamples(quotaSamplesPath(root)).length, 1, "fresh at start is enough for a long delegation");
	assert.equal(spend.get("claude"), 10);
	updateQuotaLimit("claude", 5, quotaLimitsPath(root));
	const check = await checkAccountLimit({ account: "claude", slot: "explore-1", model: "m", agents: [], deps, accountSpend: spend });
	assert.equal(check.blocked, true);
	assert.match(check.message ?? "", /~10%/);

	const oldRoot = tempRoot(t);
	const oldDeps: QuotaReaderDeps = { home: oldRoot, now: () => fixedNow, readQuota: async (account) => afterSnapshot(account) };
	const oldBefore = snapshot("claude", "pro", 80, 50, "2026-12-22T17:00:00Z", new Date(fixedNow - 200_000).toISOString());
	const oldSpend = new Map<string, number>();
	const oldDelta = await measureDelegation({ slot: "work-1", account: "claude", before: oldBefore, deps: oldDeps, accountSpend: oldSpend, startedAt: fixedNow - 120_000 });
	assert.equal(oldDelta, 10);
	assert.equal(readQuotaSamples(quotaSamplesPath(oldRoot)).length, 0, "already old at start is rejected");
	const oldCheck = await checkAccountLimit({ account: "claude", slot: "explore-1", model: "m", agents: [], deps: oldDeps, accountSpend: oldSpend });
	assert.equal(oldCheck.blocked, false, "no baseline is kept from a reading already old at start");
});

test("limits: a concurrent measurement does not add its delta to accountSpend but keeps the ceiling baseline", async (t) => {
	const root = tempRoot(t);
	const deps: QuotaReaderDeps = { home: root, readQuota: async (account) => snapshot(account, "pro", 70) };
	const spend = new Map<string, number>();
	const concurrentDelta = await measureDelegation({ slot: "work-1", account: "claude", before: snapshot("claude", "pro", 80), deps, accountSpend: spend, concurrent: true });
	assert.equal(concurrentDelta, 10);
	assert.equal(spend.get("claude"), undefined, "overlapping runs do not add the same drop twice");
	assert.equal(readQuotaSamples(quotaSamplesPath(root)).length, 0);
	updateQuotaLimit("claude", 5, quotaLimitsPath(root));
	const check = await checkAccountLimit({ account: "claude", slot: "explore-1", model: "m", agents: [], deps, accountSpend: spend });
	assert.equal(check.blocked, true, "the ceiling still uses the baseline");
	assert.match(check.message ?? "", /~10%/);
	const sequentialDelta = await measureDelegation({ slot: "work-2", account: "claude", before: snapshot("claude", "pro", 80), deps, accountSpend: spend });
	assert.equal(sequentialDelta, 10);
	assert.equal(spend.get("claude"), 10);
});

test("limits: delegation prefetch reads only same-role accounts in parallel and ignores other roles", async (t) => {
	const root = tempRoot(t);
	const agents: readonly PodaAgentInfo[] = [
		{ slot: "work-1", harness: "claude", model: "sonnet", effort: null, role: "Trabajo", canWrite: true, account: "claude" },
		{ slot: "work-2", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true, account: "codex" },
		{ slot: "work-3", harness: "antigravity", model: "gemini", effort: null, role: "Trabajo", canWrite: true, account: "antigravity" },
		{ slot: "explore-1", harness: "commandcode", model: "m", effort: null, role: "Exploración", canWrite: false, account: "commandcode" },
	];
	let started = 0;
	let commandCalls = 0;
	let releaseBarrier: (() => void) | null = null;
	const barrier = new Promise<void>((resolve) => void (releaseBarrier = resolve));
	const readQuota = async (account: string): Promise<QuotaSnapshot | null> => {
		if (account === "commandcode") {
			commandCalls += 1;
			return snapshot(account, "pro", 80);
		}
		if (account === "codex" || account === "antigravity") {
			started += 1;
			if (started === 2) releaseBarrier!();
			await barrier;
		}
		return snapshot(account, "pro", 80);
	};
	const sent: string[] = [];
	const port: PodaAgentPort = {
		list: () => agents,
		send: ({ slot }): PodaAgentCall => {
			sent.push(slot);
			return {
				cancel: () => {},
				done: Promise.resolve({ ok: true, text: "done", slot, harness: "claude", model: "sonnet", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-1" }),
			};
		},
	};
	const result = await callDelegateTool(
		{ need: "a", agent: "work-1" },
		{ port, workingDir: root, clean: false, accountSpend: new Map(), limits: { home: root, readQuota } },
	);
	assert.equal(result.isError, undefined, say(result));
	assert.equal(sent.length, 1);
	assert.equal(started, 2, "the two other same-role accounts were read in parallel");
	assert.equal(commandCalls, 0, "accounts of other roles are not read");
});

test("limits: a delegation prefetch bounds a hung reader and checkAccountLimit bounds its own reading", { timeout: 20_000 }, async (t) => {
	const root = tempRoot(t);
	const agents: readonly PodaAgentInfo[] = [
		{ slot: "work-1", harness: "claude", model: "sonnet", effort: null, role: "Trabajo", canWrite: true, account: "claude" },
		{ slot: "work-2", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true, account: "codex" },
		{ slot: "explore-1", harness: "commandcode", model: "m", effort: null, role: "Exploración", canWrite: false, account: "commandcode" },
	];
	let commandCalls = 0;
	const readQuota = async (account: string): Promise<QuotaSnapshot | null> => {
		if (account === "commandcode") {
			commandCalls += 1;
			return snapshot(account, "pro", 80);
		}
		if (account === "codex") return new Promise<QuotaSnapshot | null>(() => {});
		return snapshot(account, "pro", 80);
	};
	const sent: string[] = [];
	const port: PodaAgentPort = {
		list: () => agents,
		send: ({ slot }): PodaAgentCall => {
			sent.push(slot);
			return {
				cancel: () => {},
				done: Promise.resolve({ ok: true, text: "done", slot, harness: "claude", model: "sonnet", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-1" }),
			};
		},
	};
	const startedAt = Date.now();
	const result = await callDelegateTool(
		{ need: "a", agent: "work-1" },
		{ port, workingDir: root, clean: false, accountSpend: new Map(), limits: { home: root, readQuota } },
	);
	const elapsed = Date.now() - startedAt;
	assert.equal(result.isError, undefined, say(result));
	assert.equal(sent.length, 1);
	assert.equal(commandCalls, 0);
	assert.ok(elapsed >= 2_800 && elapsed < 8_000, `delegation start took ${elapsed} ms`);

	updateQuotaLimit("claude", 20, quotaLimitsPath(root));
	const checkStart = Date.now();
	const check = await checkAccountLimit({
		account: "claude",
		slot: "work-1",
		agents: [],
		deps: { home: root, readQuota: () => new Promise<QuotaSnapshot | null>(() => {}) },
	});
	const checkElapsed = Date.now() - checkStart;
	assert.ok(checkElapsed >= 2_800 && checkElapsed < 8_000, `limit check took ${checkElapsed} ms`);
	assert.equal(check.blocked, false);
	assert.equal(check.before, null);
	assert.match(check.unreadable ?? "", /could not be read/);
});

test("limits: a stale before reading or an overlapping run does not store a sample", async (t) => {
	const root = tempRoot(t);
	const fixedNow = Date.parse("2026-12-22T12:00:00Z");
	const deps: QuotaReaderDeps = {
		home: root,
		now: () => fixedNow,
		readQuota: async (account) => snapshot(account, "pro", 70, 50, "2026-12-22T17:00:00Z", new Date(fixedNow).toISOString()),
	};
	const staleBefore = snapshot("claude", "pro", 80, 50, "2026-12-22T17:00:00Z", new Date(fixedNow - 120_000).toISOString());
	const spend = new Map<string, number>();
	const delta = await measureDelegation({ slot: "work-1", account: "claude", before: staleBefore, deps, accountSpend: spend });
	assert.equal(delta, 10);
	assert.equal(readQuotaSamples(quotaSamplesPath(root)).length, 0);

	const setup = delegatingSetup(t, { limits: {}, values: { claude: [90, 90, 80, 80] } });
	const agents = setup.options.port.list(setup.root);
	const pending: ((reply: PodaAgentReply) => void)[] = [];
	const concurrentOptions = {
		...setup.options,
		port: {
			list: () => agents,
			send: ({ slot }: { slot: string }): PodaAgentCall => ({
				cancel: () => {},
				done: new Promise<PodaAgentReply>((resolve) => void pending.push((reply) => resolve({ ...reply, slot }))),
			}),
		},
	};
	const first = callDelegateTool({ need: "a", agent: "work-1" }, concurrentOptions);
	const second = callDelegateTool({ need: "b", agent: "explore-1" }, concurrentOptions);
	await waitFor(() => pending.length === 2);
	for (let index = 0; index < pending.length; index++) {
		pending[index]!({ ok: true, text: "done", slot: index === 0 ? "work-1" : "explore-1", harness: "claude", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], runId: `IDU-${index}` });
	}
	await Promise.all([first, second]);
	assert.equal(readQuotaSamples(quotaSamplesPath(setup.root)).length, 0, "overlapping runs do not trust their deltas");
});

test("limits: resetsAt tolerates five minutes and rejects a larger reset", async (t) => {
	const now = Date.parse("2026-12-22T12:00:00Z");
	const capturedAt = new Date(now).toISOString();
	const makeDeps = (root: string, afterReset: string): QuotaReaderDeps => ({
		home: root,
		now: () => now,
		readQuota: async (account) => snapshot(account, "pro", 65, 50, afterReset, capturedAt),
	});
	const toleratedRoot = tempRoot(t);
	const tolerated = await measureDelegation({
		slot: "work-1",
		account: "claude",
		before: snapshot("claude", "pro", 80, 50, "2026-12-22T17:00:00Z", capturedAt),
		deps: makeDeps(toleratedRoot, "2026-12-22T17:03:00Z"),
		accountSpend: new Map(),
	});
	assert.equal(tolerated, 15);
	assert.equal(readQuotaSamples(quotaSamplesPath(toleratedRoot)).length, 1);
	const resetRoot = tempRoot(t);
	const reset = await measureDelegation({
		slot: "work-1",
		account: "claude",
		before: snapshot("claude", "pro", 80, 50, "2026-12-22T17:00:00Z", capturedAt),
		deps: makeDeps(resetRoot, "2026-12-22T17:06:00Z"),
		accountSpend: new Map(),
	});
	assert.equal(reset, null);
	assert.equal(readQuotaSamples(quotaSamplesPath(resetRoot)).length, 0);
});

test("limits: several meters use the slot model's meter and do not measure when the model is unknown", async (t) => {
	const multi = (claudeFive: number, geminiFive: number): QuotaSnapshot => ({
		source: "agy",
		harness: "antigravity",
		billingModel: "plan",
		plan: null,
		capturedAt: new Date().toISOString(),
		stale: false,
		unknownReason: null,
		meters: {
			"gemini-models": {
				id: "gemini-models",
				label: "Gemini Models",
				windows: { "5h": { remainingPercent: geminiFive, resetsAt: null, resetsInSeconds: null, windowSeconds: 18_000 } },
			},
			"claude-and-gpt-models": {
				id: "claude-and-gpt-models",
				label: "Claude and GPT models",
				windows: { "5h": { remainingPercent: claudeFive, resetsAt: null, resetsInSeconds: null, windowSeconds: 18_000 } },
			},
		},
	});
	const root = tempRoot(t);
	const deps: QuotaReaderDeps = { home: root, readQuota: async () => multi(70, 95) };
	const delta = await measureDelegation({
		slot: "work-1",
		account: "antigravity",
		model: "claude-opus-5-5-high",
		before: multi(80, 95),
		deps,
		accountSpend: new Map(),
	});
	assert.equal(delta, 10);
	const samples = readQuotaSamples(quotaSamplesPath(root));
	assert.equal(samples.length, 1);
	assert.equal(samples[0]!.deltaPercent, 10);
	const unknown = await measureDelegation({
		slot: "work-1",
		account: "antigravity",
		before: multi(80, 95),
		deps,
		accountSpend: new Map(),
	});
	assert.equal(unknown, null);
	assert.equal(readQuotaSamples(quotaSamplesPath(root)).length, 1);
});

test("limits: a rerouted run measures and adds to the account that really executed it", async (t) => {
	const { root, options } = delegatingSetup(t, { limits: {}, values: { claude: [90], codex: [80, 70] } });
	const listAgents = options.port.list;
	const reroutedOptions = {
		...options,
		port: {
			list: () => listAgents(root),
			send: (): PodaAgentCall => ({
				cancel: () => {},
				done: Promise.resolve<PodaAgentReply>({
					ok: true,
					text: "done",
					slot: "work-2",
					ranSlot: "work-2",
					harness: "codex",
					model: "gpt-5",
					sessionId: null,
					durationMs: 1000,
					tokens: null,
					notes: [],
					runId: "IDU-reroute",
				}),
			}),
		},
	};
	const result = await callDelegateTool({ need: "a", agent: "work-1" }, reroutedOptions);
	assert.equal(result.isError, undefined, say(result));
	const samples = readQuotaSamples(quotaSamplesPath(root));
	assert.equal(samples.length, 1);
	assert.deepEqual([samples[0]!.slot, samples[0]!.account, samples[0]!.deltaPercent], ["work-2", "codex", 10]);
	assert.equal(options.accountSpend!.get("codex"), 10);
	assert.equal(options.accountSpend!.get("claude"), undefined);
});

test("limits: the listing reads accounts in parallel and waits at most three seconds, saying what is missing", { timeout: 15_000 }, async (t) => {
	const root = tempRoot(t);
	let started = 0;
	let releaseBarrier: (() => void) | null = null;
	const barrier = new Promise<void>((resolve) => void (releaseBarrier = resolve));
	const readQuota = async (account: string): Promise<QuotaSnapshot | null> => {
		if (account === "claude" || account === "codex") {
			started += 1;
			if (started === 2) releaseBarrier!();
			await barrier;
			return snapshot(account, "pro", 80);
		}
		if (account === "commandcode") return new Promise<QuotaSnapshot | null>(() => {});
		return null;
	};
	const agents: readonly PodaAgentInfo[] = [
		{ slot: "work-1", harness: "claude", model: "sonnet", effort: null, role: "Trabajo", canWrite: true, account: "claude" },
		{ slot: "work-2", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true, account: "codex" },
		{ slot: "work-3", harness: "commandcode", model: "m", effort: null, role: "Trabajo", canWrite: true, account: "commandcode" },
	];
	const startedAt = Date.now();
	const lines = await quotaAccountLines(agents, { deps: { home: root, readQuota } });
	const elapsed = Date.now() - startedAt;
	assert.ok(elapsed >= 2_800 && elapsed < 8_000, `listing took ${elapsed} ms`);
	assert.equal(lines.length, 3);
	assert.match(lines[0]!, /Account claude · plan pro · 5h 80%/);
	assert.match(lines[1]!, /Account codex · plan pro · 5h 80%/);
	assert.match(lines[2]!, /Account commandcode · .*sin lectura de cuota \(no respondió a tiempo\)/);
});

function readProfilesShape(): undefined {
	// Keeps the profile type imported and documented as the shape accountOfProfile accepts.
	const profile: IduProfile = { harness: "claude", model: "sonnet" };
	return accountOfAgent({ harness: profile.harness, model: profile.model }) === "claude" ? undefined : undefined;
}

test("limits: a stale cached reading with a ceiling is unreadable, never a baseline or spend", async (t) => {
	const root = tempRoot(t);
	const fixedNow = Date.parse("2026-12-22T12:00:00Z");
	updateQuotaLimit("claude", 20, quotaLimitsPath(root));
	const stale = snapshot("claude", "pro", 90, 50, "2026-12-22T17:00:00Z", new Date(fixedNow - 120_000).toISOString());
	const spend = new Map<string, number>();
	const check = await checkAccountLimit({
		account: "claude",
		slot: "work-1",
		model: "m",
		agents: [],
		deps: { home: root, now: () => fixedNow, readQuota: async () => stale },
		accountSpend: spend,
	});
	assert.equal(check.blocked, false);
	assert.equal(check.before, null);
	assert.match(check.unreadable ?? "", /could not be read/);
	const fresh = snapshot("claude", "pro", 60, 50, "2026-12-22T17:00:00Z", new Date(fixedNow).toISOString());
	const second = await checkAccountLimit({
		account: "claude",
		slot: "explore-1",
		model: "m",
		agents: [],
		deps: { home: root, now: () => fixedNow, readQuota: async () => fresh },
		accountSpend: spend,
	});
	assert.equal(second.blocked, false, "the stale reading was never stored as the turn baseline");
});

test("limits: the closing measurement read is bounded and returns null on timeout", { timeout: 15_000 }, async (t) => {
	const root = tempRoot(t);
	const deps: QuotaReaderDeps = { home: root, readQuota: () => new Promise<QuotaSnapshot | null>(() => {}) };
	const startedAt = Date.now();
	const delta = await measureDelegation({
		slot: "work-1",
		account: "claude",
		before: snapshot("claude", "pro", 90),
		deps,
		accountSpend: new Map(),
	});
	const elapsed = Date.now() - startedAt;
	assert.equal(delta, null);
	assert.ok(elapsed >= 2_800 && elapsed < 8_000, `closing read took ${elapsed} ms`);
});

test("limits: a call cancelled or server closed during quota reads starts nothing and releases its place", async (t) => {
	for (const why of ["cancel", "closed"] as const) {
		const root = tempRoot(t);
		updateQuotaLimit("claude", 20, quotaLimitsPath(root));
		const agents: readonly PodaAgentInfo[] = [
			{ slot: "work-1", harness: "claude", model: "sonnet", effort: null, role: "Trabajo", canWrite: true, account: "claude" },
			{ slot: "work-2", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true, account: "codex" },
		];
		let release: ((value: QuotaSnapshot | null) => void) | null = null;
		let hang = true;
		const readQuota = async (account: string): Promise<QuotaSnapshot | null> => {
			if (account === "claude" && hang) return await new Promise<QuotaSnapshot | null>((resolve) => void (release = resolve));
			return snapshot(account, "pro", 90);
		};
		let sent = 0;
		const port: PodaAgentPort = {
			list: () => agents,
			send: ({ slot }): PodaAgentCall => {
				sent += 1;
				return {
					cancel: () => {},
					done: Promise.resolve({
						ok: true,
						text: "done",
						slot,
						harness: agents.find((agent) => agent.slot === slot)!.harness,
						model: "m",
						sessionId: null,
						durationMs: 10,
						tokens: null,
						notes: [],
						runId: "IDU-1",
					}),
				};
			},
		};
		const options: DelegateToolOptions = {
			port,
			workingDir: root,
			clean: false,
			started: { count: 0 },
			busy: new Map(),
			writing: { count: 0 },
			accountSpend: new Map(),
			closed: { value: false },
			limits: { home: root, readQuota },
		};
		const controller = new AbortController();
		const running = callDelegateTool({ need: "a", agent: "work-1" }, options, { signal: controller.signal });
		await waitFor(() => release !== null);
		if (why === "cancel") controller.abort();
		else options.closed!.value = true;
		hang = false;
		release!(snapshot("claude", "pro", 90));
		const result = await running;
		assert.equal(result.isError, true);
		assert.match(say(result), why === "cancel" ? /Cancelled/ : /orchestrator is gone/);
		await waitFor(() => options.busy!.size === 0 && (options.writing?.count ?? 0) === 0 && options.started!.count === 0);
		assert.equal(sent, 0);
		assert.equal(options.busy!.size, 0);
		assert.equal(options.writing!.count, 0);
		assert.equal(options.started!.count, 0);
		if (why === "cancel") {
			const next = await callDelegateTool({ need: "b", agent: "work-1" }, options);
			assert.equal(next.isError, undefined, say(next));
			assert.equal(sent, 1, "the account is free after the cancelled start");
		}
	}
});

test("limits: the limit check and the role prefetch share one quota budget", { timeout: 15_000 }, async (t) => {
	const root = tempRoot(t);
	const agents: readonly PodaAgentInfo[] = [
		{ slot: "work-1", harness: "claude", model: "sonnet", effort: null, role: "Trabajo", canWrite: true, account: "claude" },
		{ slot: "work-2", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true, account: "codex" },
	];
	let slowOnce = true;
	const readQuota = async (account: string): Promise<QuotaSnapshot | null> => {
		if (account === "claude" && slowOnce) {
			slowOnce = false;
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			return snapshot(account, "pro", 90);
		}
		if (account === "claude") return snapshot(account, "pro", 90);
		return await new Promise<QuotaSnapshot | null>(() => {});
	};
	const sent: string[] = [];
	const port: PodaAgentPort = {
		list: () => agents,
		send: ({ slot }): PodaAgentCall => {
			sent.push(slot);
			return {
				cancel: () => {},
				done: Promise.resolve({
					ok: true,
					text: "done",
					slot,
					harness: "claude",
					model: "m",
					sessionId: null,
					durationMs: 10,
					tokens: null,
					notes: [],
					runId: "IDU-1",
				}),
			};
		},
	};
	const startedAt = Date.now();
	const result = await callDelegateTool(
		{ need: "a", agent: "work-1" },
		{ port, workingDir: root, clean: false, accountSpend: new Map(), limits: { home: root, readQuota } },
	);
	const elapsed = Date.now() - startedAt;
	assert.equal(result.isError, undefined, say(result));
	assert.equal(sent.length, 1);
	assert.ok(elapsed >= 2_800 && elapsed < 8_000, `both waits took ${elapsed} ms`);
});

test("limits: an unconfirmed stop stays active on its account until confirmed, then is not registered forever", async (t) => {
	const setup = delegatingSetup(t, { limits: { claude: 20 }, values: { claude: [90, 90, 90, 90] } });
	const agents = setup.options.port.list(setup.root);
	let calls = 0;
	const port: PodaAgentPort = {
		list: () => agents,
		send: ({ slot }): PodaAgentCall => {
			calls += 1;
			if (calls === 1) {
				return {
					cancel: () => {},
					done: Promise.resolve({
						ok: true,
						text: "done",
						slot,
						harness: "claude",
						model: "m",
						sessionId: null,
						durationMs: 100,
						tokens: null,
						notes: [],
						runId: "IDU-unconf",
						stop: "unconfirmed",
					}),
					retryStop: async () => ({ outcome: "stopped" }),
				};
			}
			return {
				cancel: () => {},
				done: Promise.resolve({
					ok: true,
					text: "done",
					slot,
					harness: agents.find((agent) => agent.slot === slot)!.harness,
					model: "m",
					sessionId: null,
					durationMs: 100,
					tokens: null,
					notes: [],
					runId: `IDU-${calls}`,
				}),
			};
		},
	};
	const options: DelegateToolOptions = { ...setup.options, port, runs: new Map(), writing: { count: 0 } };
	const first = await callDelegateTool({ need: "a", agent: "work-1" }, options);
	assert.equal(first.isError, true);
	assert.match(say(first), /stop could not be confirmed/i);
	const runId = [...options.runs!.keys()][0]!;
	const blocked = await callDelegateTool({ need: "b", agent: "explore-1" }, options);
	assert.equal(blocked.isError, true);
	assert.match(say(blocked), /already has work-1 running/i);
	assert.equal(calls, 1);
	const confirmed = await callDelegateTool({ action: "stop", run: runId }, options);
	assert.equal(confirmed.isError, undefined, say(confirmed));
	assert.equal(options.busy!.size, 0);
	assert.equal(options.writing!.count, 0);
	const after = await callDelegateTool({ need: "c", agent: "work-1" }, options);
	assert.equal(after.isError, undefined, say(after));
	assert.equal(calls, 2, "once confirmed the account is free");
});
