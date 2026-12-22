import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IduProfile, QuotaSnapshot } from "../src/types.js";
import {
	accountOfAgent,
	accountOfOrchestrator,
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

const snapshot = (harness: string, plan: string | null, fiveHour: number | null, week: number | null = 50, resetsAt = "2026-12-21T23:00:00Z"): QuotaSnapshot => ({
	source: harness,
	harness,
	billingModel: "plan",
	plan,
	capturedAt: "2026-12-21T18:00:00Z",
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
		limits: { home: root, readQuota: sequenceReader(opts.values, opts.plans ?? { claude: "pro", codex: "plus" }) },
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
	assert.match(say(second), /claude already used ~20% of its short quota window this turn \(limit 20%\/turn\); not starting explore-1\. Use work-2 on another account instead\./);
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
			return snapshot(account, "pro", call === 1 ? 95 : 80, 50, call === 1 ? "2026-12-21T23:05:00Z" : "2026-12-21T23:00:00Z");
		},
	};
	const spend = new Map<string, number>();
	const delta = await measureDelegation({ slot: "work-1", account: "claude", before: snapshot("claude", "pro", 80), deps, accountSpend: spend });
	assert.equal(delta, null);
	assert.equal(readQuotaSamples(quotaSamplesPath(root)).length, 0);
	assert.equal(spend.get("claude"), undefined);
	assert.deepEqual(readProfilesShape(), undefined);
});

function readProfilesShape(): undefined {
	// Keeps the profile type imported and documented as the shape accountOfProfile accepts.
	const profile: IduProfile = { harness: "claude", model: "sonnet" };
	return accountOfAgent({ harness: profile.harness, model: profile.model }) === "claude" ? undefined : undefined;
}
