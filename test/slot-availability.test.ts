import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { chooseAvailableSlot, quotaProblem, slotProblem, type SlotProblem } from "../src/slot-availability.js";
import { readHarnessQuota, type QuotaSource } from "../src/quota.js";
import type { IduProfile, QuotaSnapshot } from "../src/types.js";

const NOW = Date.parse("2026-12-10T16:00:00Z");
const at = (hours: number): string => new Date(NOW + hours * 3_600_000).toISOString();
const reading = (harness: string, meters: Record<string, [left: number | null, resetsAt: string | null]>, capturedAt = at(0)): QuotaSnapshot => ({
	source: harness, harness, billingModel: "plan", plan: null, capturedAt, stale: false, unknownReason: null,
	meters: Object.fromEntries(Object.entries(meters).map(([id, [remainingPercent, resetsAt]]) => [
		id, { id, label: id, windows: { week: { remainingPercent, resetsAt, resetsInSeconds: null, windowSeconds: null } } },
	])),
});
const slot = (harness: string, model: string, permissions: "read-only" | "workspace" = "read-only"): IduProfile => ({ harness, model, permissions });
const GEMINI = slot("antigravity", "gemini-4-neon-xhigh");
const AGY_CLAUDE = slot("antigravity", "claude-opus-5-5-high");

test("an account is avoided from 5% down and blocked at 0%, and a low reading holds until its reset", () => {
	const agy = reading("antigravity", { "gemini-models": [3, at(40)], "claude-and-gpt-models": [0, at(40)] }, at(-30));
	assert.deepEqual(quotaProblem(GEMINI, agy, NOW), { reason: `a antigravity (gemini-models) le queda 3% de cuota en "week", se renueva ${at(40)}`, blocks: false });
	assert.equal(quotaProblem(AGY_CLAUDE, agy, NOW)?.blocks, true, "each family has its own meter");
	assert.equal(quotaProblem(GEMINI, agy, NOW + 41 * 3_600_000), null, "the window was renewed");
	assert.equal(quotaProblem(GEMINI, reading("antigravity", { "gemini-models": [6, at(40)] }), NOW), null);
	assert.equal(quotaProblem(GEMINI, reading("antigravity", { "gemini-models": [null, at(40)] }), NOW), null, "unknown is not zero");
	assert.equal(quotaProblem(GEMINI, reading("antigravity", { "gemini-models": [0, null] }, at(-1)), NOW), null, "without a reset date an old reading proves nothing");
	assert.equal(quotaProblem(GEMINI, null, NOW), null);
	for (const meter of [
		{ week: { remainingPercent: "0", resetsAt: at(40) } }, { week: { remainingPercent: "abc", resetsAt: at(40) } },
		{ week: { remainingPercent: true, resetsAt: at(40) } }, { week: null }, "abc", null,
	]) {
		const damaged = { ...agy, meters: { "gemini-models": { id: "g", label: "g", windows: meter } } } as unknown as QuotaSnapshot;
		assert.equal(quotaProblem(GEMINI, damaged, NOW), null, `damaged cache: ${JSON.stringify(meter)}`);
	}
	assert.equal(quotaProblem(GEMINI, { ...agy, meters: { "gemini-models": null } } as unknown as QuotaSnapshot, NOW), null);
});

test("the check reads only the accounts that answer for free, and keeps the last answer of the others", async () => {
	const root = mkdtempSync(join(tmpdir(), "idu-quota-read-"));
	const cachePath = join(root, "quota-cache.json");
	const asked: string[] = [];
	const source = (harness: string, snap: QuotaSnapshot): QuotaSource => ({ id: harness, harness, available: () => true, read: async () => (asked.push(harness), snap) });
	const sources = [
		source("commandcode", reading("commandcode", { plan: [40, at(40)] })),
		source("antigravity", reading("antigravity", { "gemini-models": [99, at(40)] })),
	];
	try {
		const old = reading("antigravity", { "gemini-models": [3, at(40)] }, at(-30));
		writeFileSync(cachePath, JSON.stringify({ version: 1, cachedAt: at(-30), snapshots: [old] }));
		assert.equal((await readHarnessQuota("antigravity", { cachePath, now: NOW, sources }))?.meters["gemini-models"].windows.week.remainingPercent, 3);
		assert.equal((await readHarnessQuota("commandcode", { cachePath, now: NOW, sources }))?.meters.plan.windows.week.remainingPercent, 40);
		await readHarnessQuota("commandcode", { cachePath, now: NOW + 60_000, sources });
		assert.deepEqual(asked, ["commandcode"], "one live read, then the cache; Antigravity would cost a model call");
		const file = JSON.parse(readFileSync(cachePath, "utf8"));
		assert.deepEqual([file.cachedAt, file.snapshots.map((s: QuotaSnapshot) => s.harness)], [at(-30), ["antigravity", "commandcode"]], "a partial read does not make the rest look fresh");

		const broken = [source("commandcode", { ...reading("commandcode", {}), unknownReason: "sin red" })];
		assert.equal((await readHarnessQuota("commandcode", { cachePath, now: NOW + 3_600_000, sources: broken }))?.meters.plan.windows.week.remainingPercent, 40);
		assert.equal(await readHarnessQuota("opencode", { cachePath, now: NOW, sources }), null);

		// Claude answers over HTTPS, and only so: its other way starts the CLI.
		let free: QuotaSnapshot | null = null;
		const claude: QuotaSource = { ...source("claude", reading("claude", { plan: [99, at(40)] })), readFree: async () => free };
		assert.equal(await readHarnessQuota("claude", { cachePath, now: NOW, sources: [claude] }), null);
		free = reading("claude", { plan: [0, at(40)] });
		assert.equal((await readHarnessQuota("claude", { cachePath, now: NOW, sources: [claude] }))?.meters.plan.windows.week.remainingPercent, 0);
		assert.equal(asked.includes("claude"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const choose = (profiles: Record<string, IduProfile>, profileName: string, problems: Record<string, boolean>, tier?: "critico" | "normal") =>
	chooseAvailableSlot({
		profiles, profileName, tier,
		problemOf: async (name): Promise<SlotProblem | null> => (name in problems ? { reason: `${name} sin cuota`, blocks: problems[name] } : null),
	});

test("a blocked slot hands its run to the next one of the same role that may see and do the same", async () => {
	const profiles = {
		"audit-5": GEMINI,
		"audit-1": slot("claude", "opus"),
		"audit-2": slot("antigravity", "gemini-x", "workspace"),
		"audit-3": slot("opencode", "opencode/hy4-flash-free"),
		"audit-4": AGY_CLAUDE,
		"audit-6": slot("codex", "gpt-x"),
		"work-1": slot("codex", "gpt-x"),
	};
	assert.deepEqual(await choose(profiles, "audit-5", {}), { profileName: "audit-5", profile: GEMINI });
	const moved = await choose(profiles, "audit-5", { "audit-5": true }, "normal");
	assert.deepEqual([moved.profileName, moved.profile, moved.fallback], ["audit-4", AGY_CLAUDE, "audit-5 → audit-4: audit-5 sin cuota"], "not Claude's own plan, not another permission, not a free model");
	assert.equal((await choose(profiles, "audit-5", { "audit-5": true, "audit-4": true })).profileName, "audit-6");
	assert.equal((await choose(profiles, "audit-5", { "audit-5": true, "audit-4": false, "audit-6": true })).profileName, "audit-4", "an almost empty account beats none");

	const none = await choose(profiles, "audit-5", { "audit-5": true, "audit-4": true, "audit-6": true });
	assert.match(none.refusal!, /audit-5 sin cuota.*--no-rules/);
	const last = await choose(profiles, "audit-5", { "audit-5": false, "audit-4": false, "audit-6": true });
	assert.deepEqual([last.profileName, last.fallback, last.refusal], ["audit-5", undefined, undefined], "nobody is better, so it goes ahead");
});

test("a paused slot takes no work, its run goes to the next one, and it comes back as it was", async () => {
	const paused = { ...GEMINI, paused: "no contesta" };
	const unread = async () => null;
	assert.deepEqual(await slotProblem("audit-2", paused, () => undefined, unread), { reason: "en pausa: no contesta", blocks: true });
	assert.equal(await slotProblem("audit-2", { ...paused, paused: "" }, () => undefined, unread), null);
	const profiles = { "audit-2": paused, "audit-3": GEMINI };
	const choice = await chooseAvailableSlot({ profiles, profileName: "audit-2", problemOf: (name, profile) => slotProblem(name, profile, () => undefined, unread) });
	assert.deepEqual([choice.profileName, choice.fallback], ["audit-3", "audit-2 → audit-3: en pausa: no contesta"]);
});

test("a misspelled slot is skipped and does not cancel the change for the rest of the fleet", async () => {
	const profiles = { "audit-5": GEMINI, "audit-1": { harness: "opencode", model: 5 } as unknown as IduProfile, "audit-2": {} as IduProfile, "audit-3": AGY_CLAUDE };
	assert.equal((await choose(profiles, "audit-5", { "audit-5": true })).profileName, "audit-3");
	const failing = await chooseAvailableSlot({
		profiles: { "audit-5": GEMINI, "audit-1": slot("codex", "gpt-x"), "audit-3": AGY_CLAUDE }, profileName: "audit-5",
		problemOf: async (name) => {
			if (name === "audit-1") throw new Error("no se pudo revisar");
			return name === "audit-5" ? { reason: "sin cuota", blocks: true } : null;
		},
	});
	assert.equal(failing.profileName, "audit-3");
});

test("a free model may take over from another free one, and only where the tier allows it", async () => {
	const profiles = { "work-1": slot("opencode", "opencode/muse-ember-1.1-free"), "work-2": slot("opencode", "opencode/hy4-flash-free") };
	assert.equal((await choose(profiles, "work-1", { "work-1": true }, "normal")).profileName, "work-2");
	assert.ok((await choose(profiles, "work-1", { "work-1": true }, "critico")).refusal);
});

/* The whole path: the CLI, the dispatcher and the saved record. No harness is on PATH, so no model can run. */
test("delegate leaves a spent account before starting it, and says so", () => {
	const root = mkdtempSync(join(tmpdir(), "idu-fallback-"));
	const iduHome = join(root, "home");
	for (const dir of ["runtime", "cache"]) mkdirSync(join(iduHome, dir), { recursive: true });
	writeFileSync(join(iduHome, "cache", "models-dev.json"), JSON.stringify({ "opencode-go": { models: { k: { id: "k", cost: { input: 1, output: 2 } } } } }));
	const breaker = { id: "b", accountKey: "opencode-go:default", reason: "weekly", errorClass: "QUOTA_EXHAUSTED", strikes: 1, openedAt: at(0), expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
	writeFileSync(join(iduHome, "remediations.json"), JSON.stringify({ schemaVersion: 1, updatedAt: at(0), accountBreakers: { "opencode-go:default": breaker }, versionQuarantines: {}, timeoutOverrides: {} }));
	const save = (profiles: Record<string, IduProfile>) => writeFileSync(join(iduHome, "profiles.json"), JSON.stringify({ replaceDefaults: true, profiles }));
	const run = (...extra: string[]) => {
		const env: NodeJS.ProcessEnv = { ...process.env, IDU_HOME: iduHome, IDU_SKIP_VERSION_CANARY: "1", HOME: root, USERPROFILE: root };
		for (const key of ["IDU_WORKER", "IDU_FLEET", "IDU_NO_RULES"]) delete env[key];
		for (const key of Object.keys(env)) if (/^path$/i.test(key)) env[key] = "";
		const out = spawnSync(process.execPath, [resolve("dist", "src", "cli.js"), "delegate", "hola", "--profile", "audit-5", ...extra], { env, cwd: root, encoding: "utf8", windowsHide: true });
		return `${out.stdout}\n${out.stderr}`;
	};
	const records = () => {
		try {
			return readdirSync(join(iduHome, "sessions")).filter((f) => /^IDU-/.test(f)).map((f) => JSON.parse(readFileSync(join(iduHome, "sessions", f), "utf8")));
		} catch {
			return [];
		}
	};
	try {
		save({ "audit-5": slot("opencode", "opencode-go/k") });
		assert.match(run(), /Sin agente disponible: la cuenta opencode-go:default está bloqueada/);
		assert.deepEqual(records(), [], "refused before anything is written");

		save({ "audit-5": slot("opencode", "opencode-go/k"), "audit-1": GEMINI });
		assert.match(run(), /"fallback": "audit-5 → audit-1: la cuenta opencode-go:default está bloqueada/);
		const [record] = records();
		assert.deepEqual([record.request.profile, record.profile.model, /^audit-5 → audit-1/.test(record.fallback), /-audit-1-/.test(record.runId)], ["audit-1", GEMINI.model, true, true]);

		const before = records().length;
		for (const how of [["--session", "mia"], ["--parent", "otra"]]) {
			const said = run(...how);
			assert.match(said, /Sin agente disponible: la cuenta opencode-go:default está bloqueada.*solo puede seguir en "audit-5"/, `${how[0]}: nobody takes its place, and it does not start spent`);
			assert.doesNotMatch(said, /audit-5 → audit-1/, "a session stays with its CLI");
		}
		assert.equal(records().length, before, "refused before anything is written");
		assert.doesNotMatch(run("--session", "mia", "--no-rules"), /Sin agente disponible|audit-5 → audit-1/, "the user may still insist");
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	}
});
