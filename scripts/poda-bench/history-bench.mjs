// PODA delegation-history benchmark.
// Usage: node scripts/poda-bench/history-bench.mjs
// Deterministic seeded synthetic records; all temporary data lives in a mkdtemp folder removed at the end.
// Raw results are written under tmp/stage4/history/.
//
// Variants:
//   v1  current dist: readPodaDelegations + agentStandings + usualSpend + recommendation (synchronous, main thread)
//   v2  incremental compact summary (atomic sidecar, ledger byte offset + head/tail fingerprint, rebuild on mismatch)
//   v3  node:sqlite (one table, WAL, indexes)
//   v4  current read+query inside a worker_thread (main thread waits, worker does the work)
//   ref full-history current agentStandings over every record (correctness reference, not timed as a variant)
import {
	appendFileSync,
	closeSync,
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { tmpdir, cpus, totalmem, platform, release, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";
import { filePodaDelegationLedger, outcomeOf, readPodaDelegations } from "../../dist/src/poda/terminal/delegations.js";
import {
	agentStandings,
	bestByRole,
	median,
	measureVersion,
	roleOf,
	shadowChoice,
	spentBy,
	usualSpend,
} from "../../dist/src/poda/terminal/learning.js";

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = join(dirname(SCRIPT), "..", "..");
const SEED = 0x5eedc0de;
const NOW_MS = Date.parse("2026-12-24T00:00:00.000Z");
const NOW_ISO = new Date(NOW_MS).toISOString();
const DAY_MS = 24 * 60 * 60 * 1000;
const LATELY_DAYS = 30;
const HALF_LIFE_DAYS = 15;
const HOT_MS = 32 * DAY_MS; // keep the whole 30-day window plus a boundary margin
const TARGET_SLOT = "work-1";
const TARGET_ROLE = "work";
const TARGET_HARNESS = "pi";
const TARGET_VERSION = 1;
const SIZES = process.env.HISTORY_BENCH_SIZES ? process.env.HISTORY_BENCH_SIZES.split(",").map(Number) : [1000, 10000, 100000, 1000000];
const REPS = 100;
const COLD_REPS = 3;
const EXTRA_REPS = 100;
const HEAD_BYTES = 8192;
const TAIL_HASH_BYTES = 4096;
const SUMMARY_FILE = "summary.json";
const DB_FILE = "history.sqlite";
const LEDGER_FILE = "delegations.jsonl";

const SLOTS = [
	{ name: "work-1", weight: 24, harness: "pi", model: "synthetic/pi-work-a" },
	{ name: "work-2", weight: 20, harness: "pi", model: "synthetic/pi-work-b" },
	{ name: "work-3", weight: 18, harness: "opencode", model: "synthetic/oc-work-a" },
	{ name: "work-4", weight: 14, harness: "codex", model: "synthetic/codex-work-a" },
	{ name: "explore-1", weight: 10, harness: "pi", model: "synthetic/pi-explore" },
	{ name: "explore-2", weight: 8, harness: "opencode", model: "synthetic/oc-explore" },
	{ name: "audit-1", weight: 6, harness: "claude", model: "synthetic/claude-audit" },
];
const KIND_LIMITS = [
	["run", 0.17],
	["direct", 0.97],
	["turn", 0.985],
	["aux", 0.993],
	["held", 0.997],
	["correction", 1.0],
];

// ---------------------------------------------------------------- deterministic data

function rngFor(i) {
	let s = (SEED ^ Math.imul((i + 1) >>> 0, 0x9e3779b1)) >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const kindAt = (i) => {
	const r = rngFor(i)();
	for (const [kind, limit] of KIND_LIMITS) if (r < limit) return kind;
	return "direct";
};
const hex = (rng, n) => {
	let out = "";
	for (let i = 0; i < n; i++) out += "0123456789abcdef"[Math.floor(rng() * 16)];
	return out;
};
const iso = (ms) => new Date(ms).toISOString();
const runIdFor = (i) => `run-${i.toString(36)}-${(Math.imul(i + 1, 2654435761) >>> 0).toString(16).slice(0, 6)}`;
const parentFor = (i) => `poda-terminal:screen-${i % 3}:turn-${Math.floor(i / 24)}`;
const findPrevRun = (i) => {
	for (let d = 1; d <= 240 && i - d >= 0; d++) if (kindAt(i - d) === "run") return i - d;
	return null;
};
const pickSlot = (rng) => {
	let r = rng() * 100;
	for (const slot of SLOTS) {
		r -= slot.weight;
		if (r <= 0) return slot;
	}
	return SLOTS[SLOTS.length - 1];
};
const syntheticPath = (rng) => {
	const family = ["core", "ui", "data", "net", "cli", "docs"][Math.floor(rng() * 6)];
	return `src/synthetic/${family}/module-${Math.floor(rng() * 240)}.ts`;
};
const syntheticPaths = (rng, count) => {
	const out = new Set();
	for (let i = 0; i < count; i++) out.add(syntheticPath(rng));
	return [...out];
};

function makeAccount(rng, harness, spentBase) {
	const version = rng() < 0.4 ? 2 : 1;
	const newInput = Math.floor(spentBase * (0.25 + rng() * 0.55));
	const cacheRead = Math.floor(rng() * 120000);
	const cacheWrite = Math.floor(rng() * 16000);
	const outputVisible = Math.floor(spentBase * (0.12 + rng() * 0.3));
	const reasoning = Math.floor(rng() * 4000);
	const inclusive = harness === "codex" || harness === "opencode" ? rng() < 0.5 : false;
	return {
		version,
		harness,
		newInput,
		inputTotal: newInput + (inclusive ? cacheRead : 0),
		cacheRead,
		cacheWrite,
		outputVisible,
		reasoning,
		costUsd: rng() < 0.5 ? Number((spentBase / 500000).toFixed(4)) : null,
		costOrigin: rng() < 0.5 ? harness : null,
		cacheAccounting: inclusive ? "inclusive" : harness === "pi" || harness === "claude" ? "separate" : "unknown",
		reasoningAccounting: harness === "opencode" ? "separate" : "inclusive",
		...(rng() < 0.2 ? { cacheWrite1h: Math.floor(cacheWrite * 0.4) } : {}),
	};
}

function outcomeFor(rng) {
	const r = rng();
	if (r < 0.78) return "finished";
	if (r < 0.86) return "failed";
	if (r < 0.91) return "incomplete";
	if (r < 0.94) return "stopped";
	if (r < 0.96) return "not_started";
	return "unknown";
}

function makeRecord(i, atMs) {
	const rng = rngFor(i);
	let kind = "direct";
	const kr = rng();
	for (const [k, limit] of KIND_LIMITS) {
		if (kr < limit) {
			kind = k;
			break;
		}
	}
	const base = {
		v: 1,
		at: iso(atMs),
		kind,
		parent: parentFor(i),
		asked: "",
		slot: null,
		words: [],
		needHash: "",
		files: 0,
		labels: [],
	};
	if (kind === "run") {
		const asked = pickSlot(rng);
		const reroute = rng() < 0.06 ? pickSlot(rng) : asked;
		const outcome = outcomeFor(rng);
		const ok = outcome === "finished" || (outcome === "incomplete" && rng() < 0.5);
		const wrote = asked.name.startsWith("work-") ? rng() < 0.85 : rng() < 0.25;
		const spentBase = 8000 + Math.floor(rng() * 190000);
		const hasAccounting = rng() < 0.57;
		const changed = wrote ? syntheticPaths(rng, Math.floor(rng() * 32)) : undefined;
		const labels = rng() < 0.05 ? ["overconsumed"] : [];
		const words = Array.from({ length: 2 + Math.floor(rng() * 6) }, () => hex(rng, 10));
		const run = {
			...base,
			asked: asked.name,
			slot: asked.name,
			words,
			needHash: hex(rng, 16),
			files: Math.floor(rng() * 6),
			labels,
			runId: outcome === "not_started" ? null : runIdFor(i),
			ranSlot: reroute.name,
			harness: reroute.harness,
			model: reroute.model,
			ok,
			outcome,
			startedAt: iso(atMs - Math.floor(1000 + rng() * 120000)),
			durationMs: outcome === "not_started" ? Math.floor(rng() * 900) : Math.floor(1000 + rng() * 300000),
			tokens: outcome === "not_started" ? null : { input: Math.floor(spentBase * 0.7), output: Math.floor(spentBase * 0.3) },
			...(outcome === "stopped" ? { stoppedBy: ["user", "orchestrator", "budget", "turn_end"][Math.floor(rng() * 4)] } : {}),
			...(hasAccounting && outcome !== "not_started" ? { accounting: makeAccount(rng, reroute.harness, spentBase) } : {}),
			...(rng() < 0.45 ? { shadow: { among: [asked.name, pickSlot(rng).name], pick: rng() < 0.5 ? asked.name : reroute.name, byRole: rng() < 0.6 } } : {}),
			delivered: Array.from({ length: Math.floor(rng() * 7) }, () => `synthetic-tool-${Math.floor(rng() * 12)}`),
			...(rng() < 0.7 ? { notes: Array.from({ length: 1 + Math.floor(rng() * 4) }, () => `synthetic note ${hex(rng, 8)}: checked the generated module and left the synthetic work tree unchanged`) } : {}),
			...(rng() < 0.06 ? { source: { harness: reroute.harness, model: reroute.model } } : {}),
			...(rng() < 0.1 ? { rate: { source: "models.dev", list: "synthetic-list", own: true, model: reroute.model, at: iso(atMs), in: 1.25 + rng(), out: 4.5 + rng() * 5, read: rng() * 0.5, write: rng() * 2, write1h: rng() * 4, over: 200000 } } : {}),
			wrote,
			...(changed ? { changed } : {}),
			...(changed && rng() < 0.15 ? { dirty: [changed[Math.floor(rng() * changed.length)]] } : {}),
			exclusive: rng() < 0.75,
			...(rng() < 0.18 ? { quota: { before: null, after: null } } : {}),
			...(rng() < 0.02 ? { retry: { of: runIdFor(Math.max(0, i - 1)), after: "failed" } } : {}),
			...(rng() < 0.003 ? { unattributed: 1, unattributedSlots: [reroute.name] } : {}),
		};
		if (asked.name.startsWith("audit-") && outcome !== "not_started" && rng() < 0.65) {
			const target = findPrevRun(i);
			if (target !== null) {
				const targetId = runIdFor(target);
				run.audited = targetId;
				if (rng() < 0.5) {
					run.clean = true;
					run.verdict = "clean";
					run.defects = 0;
					run.outcome = "finished";
					run.ok = true;
				} else {
					const n = 1 + Math.floor(rng() * 4);
					run.defects = n;
					run.verdict = "defects";
					run.labels = [...labels, "defects"];
					if (rng() < 0.55) run.attributed = { [targetId]: n };
					else run.unattributed = n;
				}
			}
		}
		return run;
	}
	if (kind === "direct") {
		const actions = ["edit", "edit", "edit", "edit", "edit", "edit", "undo", "test", "predict", "hit", "armario", "add", "remove"];
		const direct = actions[Math.floor(rng() * actions.length)];
		const ok = rng() < 0.9;
		const file = direct === "edit" || direct === "undo" || direct === "hit" ? syntheticPath(rng) : undefined;
		const predicted = direct === "predict" ? syntheticPaths(rng, 2 + Math.floor(rng() * 5)) : undefined;
		const rec = {
			...base,
			parent: parentFor(i),
			asked: direct === "test" ? "test:synthetic" : "",
			slot: null,
			labels: [],
			direct,
			ok,
			...(file ? { file, changed: [file], wrote: true } : {}),
			...(rng() < 0.06 ? { dirty: [syntheticPath(rng)] } : {}),
			...(predicted ? { predicted } : {}),
			...(direct === "test" ? { testName: rng() < 0.5 ? "test" : "test:unit", durationMs: Math.floor(rng() * 8000) } : {}),
			...(direct === "test" && rng() < 0.3 ? { durationMs: Math.floor(rng() * 5000) } : {}),
		};
		return rec;
	}
	if (kind === "turn") {
		const ok = rng() < 0.9;
		return {
			...base,
			asked: "",
			slot: null,
			task: `task-${Math.floor(i / 24)}`,
			turn: {
				cli: "pi",
				model: "synthetic/pi-orchestrator",
				effort: "medium",
				ok,
				cancelled: !ok && rng() < 0.2,
				violation: false,
				resumed: rng() < 0.1,
				wallMs: Math.floor(2000 + rng() * 180000),
				usage: null,
				quota: null,
			},
		};
	}
	if (kind === "aux") {
		const aux = rng() < 0.5 ? "suggestion" : "specialist";
		const harness = rng() < 0.6 ? "pi" : "opencode";
		const model = harness === "pi" ? "synthetic/pi-aux" : "synthetic/oc-aux";
		return {
			...base,
			asked: "",
			slot: null,
			aux,
			harness,
			model,
			ok: rng() < 0.95,
			startedAt: iso(atMs - Math.floor(500 + rng() * 30000)),
			durationMs: Math.floor(500 + rng() * 30000),
			tokens: { input: Math.floor(rng() * 5000), output: Math.floor(rng() * 1500) },
			...(rng() < 0.6 ? { accounting: makeAccount(rng, harness, 5000) } : {}),
		};
	}
	if (kind === "held") {
		const slot = pickSlot(rng);
		return {
			...base,
			asked: slot.name,
			slot: slot.name,
			words: Array.from({ length: 2 + Math.floor(rng() * 5) }, () => hex(rng, 10)),
			needHash: hex(rng, 16),
			labels: [rng() < 0.5 ? "recall" : "repeat"],
			...(rng() < 0.08 ? { verdict: "blocked" } : {}),
		};
	}
	const target = findPrevRun(i);
	return {
		...base,
		parent: target !== null ? parentFor(target) : parentFor(i),
		asked: "",
		slot: null,
		labels: ["corrected"],
	};
}

function timestampFor(i, n) {
	const spanDays = Math.max(3, n / 350);
	const step = (spanDays * DAY_MS) / Math.max(1, n);
	return Math.round(NOW_MS - (n - 1 - i) * step);
}

function kindMixRecord(i) {
	return kindAt(i);
}

// ---------------------------------------------------------------- small file/POSIX-ish helpers

function sha256Range(path, start, length) {
	const len = Math.max(0, length);
	const buffer = Buffer.alloc(len);
	if (len === 0) return createHash("sha256").update(buffer).digest("hex");
	const fd = openSync(path, "r");
	try {
		readSync(fd, buffer, 0, len, start);
	} finally {
		closeSync(fd);
	}
	return createHash("sha256").update(buffer).digest("hex");
}
function ledgerFingerprint(path, offset) {
	const size = existsSync(path) ? statSync(path).size : 0;
	const headLen = Math.min(HEAD_BYTES, Math.max(0, offset));
	const tailLen = Math.min(TAIL_HASH_BYTES, Math.max(0, offset));
	return {
		headHash: sha256Range(path, 0, headLen),
		tailHash: sha256Range(path, Math.max(0, offset - tailLen), tailLen),
	};
}
function appendLedgerLine(path, record) {
	const line = `${JSON.stringify(record)}\n`;
	appendFileSync(path, line, { encoding: "utf8", mode: 0o600 });
	return Buffer.byteLength(line);
}
function quantile(sorted, q) {
	if (sorted.length === 0) return null;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
	return sorted[idx];
}
function summaryStats(samples) {
	const sorted = [...samples].sort((a, b) => a - b);
	const total = samples.reduce((sum, v) => sum + v, 0);
	return {
		n: samples.length,
		p50: quantile(sorted, 0.5),
		p95: quantile(sorted, 0.95),
		p99: quantile(sorted, 0.99),
		min: sorted[0] ?? null,
		max: sorted[sorted.length - 1] ?? null,
		mean: samples.length ? total / samples.length : null,
		totalMs: total,
		samples: samples.map((v) => Number(v.toFixed(4))),
	};
}
function usageMs(startUsage) {
	const now = process.cpuUsage(startUsage);
	return (now.user + now.system) / 1000;
}
const rssPeakMB = () => Math.round((process.resourceUsage().maxRSS / 1024) * 10) / 10;
const rssNowMB = () => Math.round((process.memoryUsage().rss / 1048576) * 10) / 10;
function sizeOf(path) {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}
function taskTypeOf(record, effSlot) {
	if (record.kind === "run") return `run:${effSlot ? roleOf(effSlot) : "none"}`;
	if (record.kind === "direct") return `direct:${record.direct ?? "other"}`;
	return record.kind;
}
function seededRandom(seed) {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
function serializableStandings(map) {
	const out = {};
	for (const [slot, standing] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) out[slot] = { ...standing };
	return out;
}
function candidatesFromStandings(standings) {
	const slots = Object.keys(standings)
		.filter((slot) => roleOf(slot) === TARGET_ROLE)
		.sort();
	return slots.map((slot) => ({ slot, canWrite: true }));
}
function recommendationFrom(standingsObject, seed) {
	const standings = new Map(Object.entries(standingsObject));
	const agents = candidatesFromStandings(standingsObject);
	const chosen = agents[0] ?? { slot: TARGET_SLOT, canWrite: true };
	const choice = agents.length
		? shadowChoice({ chosen, agents, standings, byRole: true, random: seededRandom(seed) })
		: null;
	const best = bestByRole(Object.keys(standingsObject), standings);
	return { choice, best };
}
// ---------------------------------------------------------------- compact standings (shared by v2/v3)

function compactRun(record) {
	const effSlot = record.ranSlot ?? record.slot;
	const mv = measureVersion(record);
	const harness = record.harness ?? null;
	return {
		atMs: Date.parse(record.at),
		slot: effSlot || null,
		runId: record.runId ?? null,
		parent: record.parent ?? null,
		wrote: record.wrote === true,
		outcome: outcomeOf(record),
		over: Array.isArray(record.labels) && record.labels.includes("overconsumed"),
		spent: spentBy(record),
		measure: `${mv}:${harness ?? ""}`,
		measureVersion: mv,
		harness,
	};
}

function addDefect(found, runId, count) {
	if (!runId || !(count > 0)) return;
	found.set(runId, Math.max(found.get(runId) ?? 0, count));
}

function computeStandingsFromCompact({ records, defects, correctedParents, cleanAudited, unattributed, nowMs }) {
	const corrections = new Set(correctedParents);
	const groups = new Map();
	for (let idx = 0; idx < records.length; idx++) {
		const run = records[idx];
		if (run.outcome === undefined) run.outcome = "unknown";
		if (!run.parent || !corrections.has(run.parent)) continue;
		let group = groups.get(run.parent);
		if (!group) groups.set(run.parent, (group = []));
		group.push(idx);
	}
	const correctedIdx = new Set();
	const correctedRunIds = new Set();
	for (const group of groups.values()) {
		const live = group.filter((idx) => records[idx].outcome !== "not_started");
		const writers = live.filter((idx) => records[idx].wrote === true);
		let blamed = null;
		if (writers.length === 1) blamed = writers[0];
		else if (writers.length === 0 && live.length === 1) blamed = live[0];
		if (blamed !== null) {
			correctedIdx.add(blamed);
			correctedRunIds.add(records[blamed].runId);
		}
	}
	const unattributedBySlot = new Map();
	for (const event of unattributed) {
		if (!(event.count > 0)) continue;
		const age = (nowMs - event.atMs) / DAY_MS;
		if (!(age >= 0 && age <= LATELY_DAYS)) continue;
		for (const slot of event.slots ?? []) unattributedBySlot.set(slot, (unattributedBySlot.get(slot) ?? 0) + event.count);
	}
	const fresh = {
		runs: 0, good: 0, a: 1, b: 1, spent: [],
		overconsumed: 0, defects: 0, unattributed: 0, corrected: 0, incomplete: 0, verified: 0,
		notStarted: 0, stopped: 0, unknown: 0, notStartedInRow: 0,
	};
	const tally = new Map();
	for (let idx = 0; idx < records.length; idx++) {
		const run = records[idx];
		const slot = run.slot;
		if (!slot) continue;
		const age = (nowMs - run.atMs) / DAY_MS;
		if (!(age >= 0 && age <= LATELY_DAYS)) continue;
		let entry = tally.get(slot);
		if (!entry) {
			entry = { ...fresh, spent: [] };
			tally.set(slot, entry);
		}
		const outcome = run.outcome;
		if (outcome === "not_started") {
			entry.notStarted += 1;
			entry.notStartedInRow += 1;
			continue;
		}
		if (outcome !== "unknown") entry.notStartedInRow = 0;
		if (outcome === "stopped" || outcome === "unknown") entry[outcome] += 1;
		if (run.over) entry.overconsumed += 1;
		const defectsHere = run.runId ? (defects.get(run.runId) ?? 0) : 0;
		const corrected = correctedIdx.has(idx);
		const judged = (outcome !== "stopped" && outcome !== "unknown") || defectsHere > 0 || corrected;
		if (!judged) continue;
		const good = outcome === "finished" && defectsHere === 0 && !corrected;
		const weight = 0.5 ** (age / HALF_LIFE_DAYS);
		entry.runs += 1;
		if (good) entry.good += 1;
		if (good) entry.a += weight;
		else entry.b += weight;
		if (outcome === "incomplete") entry.incomplete += 1;
		const verified = !!(run.runId && outcome === "finished" && cleanAudited.has(run.runId) && !defects.has(run.runId) && !correctedRunIds.has(run.runId));
		if (verified) entry.verified += 1;
		entry.defects += defectsHere;
		if (corrected) entry.corrected += 1;
		const spent = run.spent;
		if (outcome === "finished" && spent !== null && spent > 0) entry.spent.push({ tokens: spent, measure: run.measure });
	}
	for (const [slot, count] of unattributedBySlot) {
		let entry = tally.get(slot);
		if (!entry) {
			entry = { ...fresh, spent: [] };
			tally.set(slot, entry);
		}
		entry.unattributed = count;
	}
	const standings = new Map();
	for (const [slot, entry] of tally) {
		const { a, b, spent, ...counts } = entry;
		const lastMeasure = spent.length ? spent[spent.length - 1].measure : null;
		const alike = lastMeasure === null ? [] : spent.filter((item) => item.measure === lastMeasure).map((item) => item.tokens);
		standings.set(slot, {
			slot,
			...counts,
			chance: a / (a + b),
			usualTokens: alike.length >= 3 ? median(alike) : null,
			alpha: a,
			beta: b,
		});
	}
	return standings;
}

function usualFromRing(ring, version) {
	let target = version;
	const samples = [];
	for (let i = ring.length - 1; i >= 0 && samples.length < 60; i--) {
		const [tokens, measured] = ring[i];
		if (target === undefined) target = measured;
		if (measured !== target) continue;
		samples.push(tokens);
	}
	return samples.length >= 5 ? median(samples) : null;
}

// ---------------------------------------------------------------- v2 incremental compact summary

function freshSummary() {
	return {
		v: 1,
		meta: { offset: 0, size: 0, headHash: "", tailHash: "" },
		maxAtMs: 0,
		lastPruneAt: 0,
		dims: { slot: {}, role: {}, model: {}, taskType: {} },
		runs: [],
		recentAll: [],
		unattributed: [],
		defects: {},
		clean: {},
		correctedParents: {},
		usual: {},
	};
}

function pruneSummary(summary) {
	const cutoff = summary.maxAtMs - HOT_MS;
	if (summary.runs.length) summary.runs = summary.runs.filter((run) => run.atMs >= cutoff);
	if (summary.recentAll.length) summary.recentAll = summary.recentAll.filter((entry) => entry[0] >= cutoff);
	if (summary.unattributed.length) summary.unattributed = summary.unattributed.filter((entry) => entry.atMs >= cutoff);
	summary.lastPruneAt = summary.maxAtMs;
}

function bumpDim(bucket, key, record, outcome, spent) {
	const k = key === null || key === undefined || key === "" ? "-" : String(key);
	let entry = bucket[k];
	if (!entry) {
		entry = { count: 0, runs: 0, finished: 0, failed: 0, notStarted: 0, tokens: 0, overconsumed: 0, defects: 0 };
		bucket[k] = entry;
	}
	entry.count += 1;
	if (record.kind === "run") {
		entry.runs += 1;
		if (outcome === "finished") entry.finished += 1;
		if (outcome === "failed") entry.failed += 1;
		if (outcome === "not_started") entry.notStarted += 1;
		if (Array.isArray(record.labels) && record.labels.includes("overconsumed")) entry.overconsumed += 1;
		entry.defects += record.defects ?? 0;
	}
	if (spent !== null) entry.tokens += spent;
}

function applyToSummary(summary, record) {
	const atMs = Date.parse(record.at);
	if (!Number.isFinite(atMs)) return;
	const effSlot = record.ranSlot ?? record.slot;
	const outcome = record.kind === "run" ? outcomeOf(record) : undefined;
	const spent = spentBy(record);
	const role = effSlot ? roleOf(effSlot) : null;
	const taskType = taskTypeOf(record, effSlot);
	bumpDim(summary.dims.slot, effSlot, record, outcome, spent);
	bumpDim(summary.dims.role, role, record, outcome, spent);
	bumpDim(summary.dims.model, record.model, record, outcome, spent);
	bumpDim(summary.dims.taskType, taskType, record, outcome, spent);
	if (atMs > summary.maxAtMs) summary.maxAtMs = atMs;
	if (effSlot) summary.recentAll.push([atMs, effSlot]);
	if (record.attributed && typeof record.attributed === "object") {
		for (const [runId, count] of Object.entries(record.attributed)) {
			if (typeof count === "number" && count > 0) summary.defects[runId] = Math.max(summary.defects[runId] ?? 0, count);
		}
	} else if (record.audited && (record.defects ?? 0) > 0) {
		summary.defects[record.audited] = Math.max(summary.defects[record.audited] ?? 0, record.defects ?? 0);
	}
	if (record.audited && record.clean === true && outcomeOf(record) === "finished") summary.clean[record.audited] = 1;
	if (record.kind === "correction" && record.parent) summary.correctedParents[record.parent] = 1;
	const unattributedCount = record.unattributed ?? 0;
	if (unattributedCount > 0) {
		summary.unattributed.push({ atMs, slots: Array.isArray(record.unattributedSlots) ? [...record.unattributedSlots] : [], count: unattributedCount });
	}
	if (record.kind === "run") {
		const compact = compactRun(record);
		summary.runs.push(compact);
		if (compact.slot && compact.outcome === "finished" && compact.harness && compact.spent !== null && compact.spent > 0) {
			const key = `${roleOf(compact.slot)}|${compact.harness}`;
			let ring = summary.usual[key];
			if (!ring) ring = summary.usual[key] = [];
			ring.push([compact.spent, compact.measureVersion]);
			if (ring.length > 512) ring.splice(0, ring.length - 512);
		}
	}
	if (summary.maxAtMs - summary.lastPruneAt > 86_400_000) pruneSummary(summary);
}

function saveSummary(dir, summary) {
	const target = join(dir, SUMMARY_FILE);
	const tmp = `${target}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(summary), "utf8");
	renameSync(tmp, target);
}

async function readLedgerLines(path, offset, onLine) {
	const stream = createReadStream(path, { encoding: "utf8", start: offset, highWaterMark: 4 * 1024 * 1024 });
	const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
	for await (const line of rl) {
		if (!line.trim()) continue;
		try {
			onLine(JSON.parse(line));
		} catch {
			// Damaged line: the original history remains the source of truth; skip it like parseLines does.
		}
	}
}

async function buildSummary(dir, path) {
	const summary = freshSummary();
	const t0 = performance.now();
	await readLedgerLines(path, 0, (record) => {
		if (record && record.v === 1 && typeof record.at === "string" && Array.isArray(record.labels)) applyToSummary(summary, record);
	});
	pruneSummary(summary);
	const size = statSync(path).size;
	const fp = ledgerFingerprint(path, size);
	summary.meta = { offset: size, size, headHash: fp.headHash, tailHash: fp.tailHash };
	summary.lastPruneAt = summary.maxAtMs;
	saveSummary(dir, summary);
	return { summary, buildMs: performance.now() - t0 };
}

async function loadSummary(dir, path) {
	const target = join(dir, SUMMARY_FILE);
	if (!existsSync(target)) {
		const built = await buildSummary(dir, path);
		return { summary: built.summary, rebuilt: true, advanced: 0, buildMs: built.buildMs };
	}
	let summary;
	try {
		summary = JSON.parse(readFileSync(target, "utf8"));
	} catch {
		const built = await buildSummary(dir, path);
		return { summary: built.summary, rebuilt: true, advanced: 0, buildMs: built.buildMs };
	}
	const size = statSync(path).size;
	const offset = summary.meta?.offset ?? -1;
	if (offset >= 0 && offset <= size) {
		const fp = ledgerFingerprint(path, offset);
		const same = fp.headHash === summary.meta.headHash && fp.tailHash === summary.meta.tailHash;
		if (same) {
			let advanced = 0;
			if (size > offset) {
				const t0 = performance.now();
				await readLedgerLines(path, offset, (record) => {
					if (record && record.v === 1 && typeof record.at === "string" && Array.isArray(record.labels)) applyToSummary(summary, record);
					advanced += 1;
				});
				pruneSummary(summary);
				const fp2 = ledgerFingerprint(path, size);
				summary.meta = { offset: size, size, headHash: fp2.headHash, tailHash: fp2.tailHash };
				summary.lastPruneAt = summary.maxAtMs;
				saveSummary(dir, summary);
				return { summary, rebuilt: false, advanced, advanceMs: performance.now() - t0 };
			}
			return { summary, rebuilt: false, advanced: 0 };
		}
	}
	const built = await buildSummary(dir, path);
	return { summary: built.summary, rebuilt: true, advanced: 0, buildMs: built.buildMs };
}

function querySummary(summary, nowMs) {
	const defects = new Map();
	for (const [runId, count] of Object.entries(summary.defects)) defects.set(runId, count);
	const records = summary.runs;
	const cleanAudited = new Set(Object.keys(summary.clean));
	const correctedParents = new Set(Object.keys(summary.correctedParents));
	const standings = computeStandingsFromCompact({
		records,
		defects,
		correctedParents,
		cleanAudited,
		unattributed: summary.unattributed,
		nowMs,
	});
	const usual = usualFromRing(summary.usual[`${TARGET_ROLE}|${TARGET_HARNESS}`] ?? [], TARGET_VERSION);
	const standingsObject = serializableStandings(standings);
	const rec = recommendationFrom(standingsObject, 0x1234abcd);
	return { standings, standingsObject, usual, rec };
}

function filterSummary(summary, slot, nowMs) {
	let count = 0;
	const from = nowMs - LATELY_DAYS * DAY_MS;
	for (const [atMs, s] of summary.recentAll) if (s === slot && atMs >= from && atMs <= nowMs) count += 1;
	return count;
}

// ---------------------------------------------------------------- v3 SQLite (one table, WAL, indexes)

function sqliteSchema(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS records (
			id INTEGER PRIMARY KEY,
			at_ms INTEGER NOT NULL,
			kind TEXT NOT NULL,
			eff_slot TEXT,
			role TEXT,
			harness TEXT,
			model TEXT,
			task_type TEXT,
			outcome TEXT,
			run_id TEXT,
			parent TEXT,
			wrote INTEGER NOT NULL DEFAULT 0,
			over INTEGER NOT NULL DEFAULT 0,
			spent INTEGER,
			measure_version INTEGER NOT NULL DEFAULT 0,
			measure TEXT,
			audited TEXT,
			defects INTEGER,
			attributed TEXT,
			has_defect INTEGER NOT NULL DEFAULT 0,
			clean_evidence INTEGER NOT NULL DEFAULT 0,
			unattributed INTEGER,
			unattributed_slots TEXT,
			has_unattributed INTEGER NOT NULL DEFAULT 0
		);
	`);
}
function sqliteIndexes(db) {
	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_kind_at ON records(kind, at_ms);
		CREATE INDEX IF NOT EXISTS idx_at ON records(at_ms);
		CREATE INDEX IF NOT EXISTS idx_slot_at ON records(eff_slot, at_ms);
		CREATE INDEX IF NOT EXISTS idx_run_id ON records(run_id);
		CREATE INDEX IF NOT EXISTS idx_parent_kind ON records(parent, kind);
		CREATE INDEX IF NOT EXISTS idx_usual ON records(kind, role, harness, measure_version, id);
		CREATE INDEX IF NOT EXISTS idx_has_defect ON records(has_defect, audited, defects, attributed) WHERE has_defect = 1;
		CREATE INDEX IF NOT EXISTS idx_clean_audited ON records(audited) WHERE clean_evidence = 1;
		CREATE INDEX IF NOT EXISTS idx_corr_parent ON records(parent) WHERE kind = 'correction';
		CREATE INDEX IF NOT EXISTS idx_unattr_at ON records(at_ms) WHERE has_unattributed = 1;
	`);
}
const INSERT_COLUMNS = [
	"at_ms", "kind", "eff_slot", "role", "harness", "model", "task_type", "outcome", "run_id", "parent",
	"wrote", "over", "spent", "measure_version", "measure", "audited", "defects", "attributed",
	"has_defect", "clean_evidence", "unattributed", "unattributed_slots", "has_unattributed",
];
const INSERT_SQL = `INSERT INTO records (${INSERT_COLUMNS.join(", ")}) VALUES (${INSERT_COLUMNS.map(() => "?").join(", ")})`;

function recordParams(record) {
	const atMs = Date.parse(record.at);
	const effSlot = record.ranSlot ?? record.slot ?? null;
	const outcome = record.kind === "run" ? outcomeOf(record) : null;
	const mv = measureVersion(record);
	const harness = record.harness ?? null;
	const spent = spentBy(record);
	const hasAttributed = record.attributed !== undefined && record.attributed !== null;
	const hasDefect = hasAttributed || (!!record.audited && (record.defects ?? 0) > 0) ? 1 : 0;
	const cleanEvidence = !!(record.audited && record.clean === true && outcomeOf(record) === "finished") ? 1 : 0;
	const unattributed = typeof record.unattributed === "number" ? record.unattributed : null;
	const slots = Array.isArray(record.unattributedSlots) ? JSON.stringify(record.unattributedSlots) : null;
	const hasUnattributed = (record.unattributed ?? 0) > 0 ? 1 : 0;
	return [
		atMs,
		record.kind,
		effSlot,
		effSlot ? roleOf(effSlot) : null,
		harness,
		record.model ?? null,
		taskTypeOf(record, effSlot),
		outcome,
		record.runId ?? null,
		record.parent ?? null,
		record.wrote === true ? 1 : 0,
		Array.isArray(record.labels) && record.labels.includes("overconsumed") ? 1 : 0,
		spent,
		mv,
		`${mv}:${harness ?? ""}`,
		record.audited ?? null,
		record.defects ?? null,
		hasAttributed ? JSON.stringify(record.attributed) : null,
		hasDefect,
		cleanEvidence,
		unattributed,
		slots,
		hasUnattributed,
	];
}

async function buildSqlite(dir, path) {
	const dbPath = join(dir, DB_FILE);
	const t0 = performance.now();
	let db = new DatabaseSync(dbPath);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;");
	sqliteSchema(db);
	db.exec("BEGIN");
	const stmt = db.prepare(INSERT_SQL);
	await readLedgerLines(path, 0, (record) => {
		if (record && record.v === 1 && typeof record.at === "string" && Array.isArray(record.labels)) stmt.run(...recordParams(record));
	});
	db.exec("COMMIT");
	db.close();
	db = new DatabaseSync(dbPath);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;");
	sqliteIndexes(db);
	db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
	db.close();
	return { buildMs: performance.now() - t0 };
}

function openSqlite(dir) {
	const db = new DatabaseSync(join(dir, DB_FILE));
	db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;");
	return db;
}

const SQLITE_STMTS = new WeakMap();
function sqliteStatements(db) {
	let stmts = SQLITE_STMTS.get(db);
	if (stmts) return stmts;
	stmts = {
		windowRuns: db.prepare(`
			SELECT id, at_ms, eff_slot, run_id, parent, wrote, outcome, over, spent, measure_version, measure, harness
			FROM records WHERE kind = 'run' AND at_ms >= ? AND at_ms <= ? ORDER BY id
		`),
		defects: db.prepare("SELECT audited, defects, attributed FROM records WHERE has_defect = 1"),
		clean: db.prepare("SELECT audited FROM records WHERE clean_evidence = 1"),
		corrections: db.prepare("SELECT parent FROM records INDEXED BY idx_corr_parent WHERE kind = 'correction' AND parent IS NOT NULL"),
		runByParent: db.prepare("SELECT id, at_ms, eff_slot, run_id, parent, wrote, outcome, over, spent, measure_version, measure, harness FROM records WHERE kind = 'run' AND parent = ? ORDER BY id"),
		unattributed: db.prepare("SELECT at_ms, unattributed, unattributed_slots FROM records WHERE has_unattributed = 1"),
		usualLatest: db.prepare("SELECT measure_version FROM records WHERE kind = 'run' AND role = ? AND harness = ? AND outcome = 'finished' AND spent IS NOT NULL AND spent > 0 ORDER BY id DESC LIMIT 1"),
		usualRows: db.prepare("SELECT spent FROM records WHERE kind = 'run' AND role = ? AND harness = ? AND measure_version = ? AND outcome = 'finished' AND spent IS NOT NULL AND spent > 0 ORDER BY id DESC LIMIT 60"),
		filter: db.prepare("SELECT COUNT(*) AS n FROM records WHERE eff_slot = ? AND at_ms >= ? AND at_ms <= ?"),
	};
	SQLITE_STMTS.set(db, stmts);
	return stmts;
}

function sqliteRunRow(row) {
	return {
		atMs: row.at_ms,
		slot: row.eff_slot || null,
		runId: row.run_id ?? null,
		parent: row.parent ?? null,
		wrote: row.wrote === 1,
		outcome: row.outcome ?? "unknown",
		over: row.over === 1,
		spent: row.spent === null || row.spent === undefined ? null : row.spent,
		measure: row.measure ?? "",
		measureVersion: row.measure_version,
		harness: row.harness ?? null,
	};
}

function querySqlite(db, nowMs) {
	const stmts = sqliteStatements(db);
	const from = nowMs - HOT_MS;
	const to = nowMs + 60_000;
	const rows = stmts.windowRuns.all(from, to);
	const records = rows.map(sqliteRunRow);
	const defects = new Map();
	for (const row of stmts.defects.all()) {
		if (row.attributed !== null && row.attributed !== undefined) {
			try {
				const obj = JSON.parse(row.attributed);
				if (obj && typeof obj === "object") {
					for (const [runId, count] of Object.entries(obj)) if (typeof count === "number" && count > 0) addDefect(defects, runId, count);
				}
			} catch {
				// Ignore damaged evidence.
			}
		} else if (row.audited && (row.defects ?? 0) > 0) {
			addDefect(defects, row.audited, row.defects ?? 0);
		}
	}
	const cleanAudited = new Set();
	for (const row of stmts.clean.all()) if (row.audited) cleanAudited.add(row.audited);
	const windowParents = new Set();
	for (const row of rows) if (row.parent) windowParents.add(row.parent);
	const correctedParents = new Set();
	for (const row of stmts.corrections.all()) if (row.parent && windowParents.has(row.parent)) correctedParents.add(row.parent);
	const seenIds = new Set(rows.map((row) => row.id));
	for (const parent of correctedParents) {
		for (const row of stmts.runByParent.all(parent)) {
			if (seenIds.has(row.id)) continue;
			seenIds.add(row.id);
			records.push(sqliteRunRow(row));
		}
	}
	const unattributed = [];
	for (const row of stmts.unattributed.all()) {
		let slots = [];
		if (row.unattributed_slots) {
			try {
				const parsed = JSON.parse(row.unattributed_slots);
				if (Array.isArray(parsed)) slots = parsed;
			} catch {
				// Ignore damaged slots.
			}
		}
		unattributed.push({ atMs: row.at_ms, slots, count: row.unattributed ?? 0 });
	}
	const standings = computeStandingsFromCompact({ records, defects, correctedParents, cleanAudited, unattributed, nowMs });
	const usual = usualSqlite(db, nowMs);
	const standingsObject = serializableStandings(standings);
	const rec = recommendationFrom(standingsObject, 0x1234abcd);
	return { standings, standingsObject, usual, rec };
}

function usualSqlite(db, nowMs) {
	const stmts = sqliteStatements(db);
	let target = TARGET_VERSION;
	if (target === undefined) {
		const row = stmts.usualLatest.get(TARGET_ROLE, TARGET_HARNESS);
		if (!row) return null;
		target = row.measure_version;
	}
	const rows = stmts.usualRows.all(TARGET_ROLE, TARGET_HARNESS, target);
	const samples = rows.map((row) => row.spent);
	return samples.length >= 5 ? median(samples) : null;
}

function filterSqlite(db, slot, nowMs) {
	const row = sqliteStatements(db).filter.get(slot, nowMs - LATELY_DAYS * DAY_MS, nowMs);
	return Number(row.n);
}

// ---------------------------------------------------------------- v1 current TypeScript / v4 worker

function currentQuery(path, nowMs) {
	const history = readPodaDelegations(path);
	const standings = agentStandings(history, nowMs);
	const usual = usualSpend(history, TARGET_ROLE, TARGET_HARNESS, TARGET_VERSION);
	const standingsObject = serializableStandings(standings);
	const rec = recommendationFrom(standingsObject, 0x1234abcd);
	return { historyRecords: history.length, standings, standingsObject, usual, rec };
}

function filterHistory(history, slot, nowMs) {
	let count = 0;
	for (const record of history) {
		const eff = record.ranSlot ?? record.slot;
		if (eff !== slot) continue;
		const age = (nowMs - Date.parse(record.at)) / DAY_MS;
		if (age >= 0 && age <= LATELY_DAYS) count += 1;
	}
	return count;
}
function currentFilter(path, slot, nowMs) {
	return filterHistory(readPodaDelegations(path), slot, nowMs);
}
function snapshotOf(result) {
	return {
		standings: result.standingsObject,
		usualSpend: result.usual,
		recommendation: result.rec,
		historyRecords: result.historyRecords ?? null,
	};
}

class WorkerClient {
	constructor(path, nowMs) {
		this.path = path;
		this.nowMs = nowMs;
		this.nextId = 1;
		this.pending = new Map();
		this.postMaxMs = 0;
		this.handlerMaxMs = 0;
	}
	async start() {
		this.worker = new Worker(new URL(import.meta.url), {
			workerData: { mode: "worker", path: this.path, nowMs: this.nowMs },
		});
		this.worker.on("message", (message) => {
			const t0 = performance.now();
			const pending = this.pending.get(message.id);
			if (pending) {
				this.pending.delete(message.id);
				pending.resolve(message.result);
			}
			this.handlerMaxMs = Math.max(this.handlerMaxMs, performance.now() - t0);
		});
		this.worker.on("error", (err) => {
			for (const pending of this.pending.values()) pending.reject(err);
			this.pending.clear();
		});
		await once(this.worker, "online");
		await this.call({ op: "ping" });
	}
	call(message) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			const t0 = performance.now();
			this.worker.postMessage({ ...message, id });
			this.postMaxMs = Math.max(this.postMaxMs, performance.now() - t0);
		});
	}
	async close() {
		await this.worker.terminate();
	}
}

function workerLoop() {
	const { path, nowMs } = workerData;
	parentPort.on("message", (message) => {
		const { id, op } = message;
		try {
			if (op === "ping") {
				parentPort.postMessage({ id, result: { ok: true } });
			} else if (op === "query") {
				const result = currentQuery(path, nowMs);
				parentPort.postMessage({
					id,
					result: {
						standingsObject: result.standingsObject,
						usual: result.usual,
						rec: result.rec,
						historyRecords: result.historyRecords,
					},
				});
			} else if (op === "filter") {
				parentPort.postMessage({ id, result: currentFilter(path, message.slot, nowMs) });
			} else if (op === "append") {
				const bytes = appendLedgerLine(path, message.record);
				parentPort.postMessage({ id, result: { bytes } });
			} else {
				parentPort.postMessage({ id, result: null });
			}
		} catch (err) {
			parentPort.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
		}
	});
}

// ---------------------------------------------------------------- timing helpers

async function measurePhase(fn, reps, loop) {
	const hist = monitorEventLoopDelay({ resolution: 1 });
	hist.enable();
	hist.reset();
	const samples = [];
	const cpuStart = process.cpuUsage();
	let last;
	for (let i = 0; i < reps; i++) {
		const t0 = performance.now();
		last = await fn(i);
		samples.push(performance.now() - t0);
	}
	const cpuMs = usageMs(cpuStart);
	hist.disable();
	const stats = summaryStats(samples);
	return {
		...stats,
		cpuMs,
		cpuMsPerOp: cpuMs / reps,
		eventLoopDelayMaxMs: hist.max / 1e6,
		longestBlockMs: stats.max,
		last,
	};
}

async function measureWorkerPhase(client, message, reps) {
	const hist = monitorEventLoopDelay({ resolution: 1 });
	hist.enable();
	hist.reset();
	client.postMaxMs = 0;
	client.handlerMaxMs = 0;
	const samples = [];
	const cpuStart = process.cpuUsage();
	let last;
	for (let i = 0; i < reps; i++) {
		const t0 = performance.now();
		last = await client.call(typeof message === "function" ? message(i) : message);
		samples.push(performance.now() - t0);
	}
	const cpuMs = usageMs(cpuStart);
	hist.disable();
	const stats = summaryStats(samples);
	return {
		...stats,
		cpuMs,
		cpuMsPerOp: cpuMs / reps,
		eventLoopDelayMaxMs: hist.max / 1e6,
		mainPostMaxMs: client.postMaxMs,
		mainHandlerMaxMs: client.handlerMaxMs,
		longestBlockMs: Math.max(client.postMaxMs, client.handlerMaxMs),
		last,
	};
}

function phasePublic(phase) {
	const { last, ...rest } = phase;
	return rest;
}

function updateSummaryOne(dir, path, summary, record, lineBytes) {
	applyToSummary(summary, record);
	const newOffset = summary.meta.offset + lineBytes;
	summary.meta.offset = newOffset;
	summary.meta.size = newOffset;
	const fp = ledgerFingerprint(path, newOffset);
	summary.meta.headHash = fp.headHash;
	summary.meta.tailHash = fp.tailHash;
	saveSummary(dir, summary);
}

async function runCold(variant, size, dir, nowMs) {
	const path = join(dir, LEDGER_FILE);
	const hist = monitorEventLoopDelay({ resolution: 1 });
	hist.enable();
	hist.reset();
	const t0 = performance.now();
	let snapshot;
	let extra = {};
	if (variant === "v1") {
		const q = currentQuery(path, nowMs);
		snapshot = snapshotOf(q);
	} else if (variant === "v2") {
		const loaded = await loadSummary(dir, path);
		const q = querySummary(loaded.summary, nowMs);
		snapshot = snapshotOf(q);
		extra = { rebuilt: loaded.rebuilt, advanced: loaded.advanced, buildMs: loaded.buildMs ?? null, advanceMs: loaded.advanceMs ?? null };
	} else if (variant === "v3") {
		const db = openSqlite(dir);
		const q = querySqlite(db, nowMs);
		snapshot = snapshotOf(q);
		db.close();
	} else if (variant === "v4") {
		const client = new WorkerClient(path, nowMs);
		await client.start();
		const q = await client.call({ op: "query" });
		snapshot = { standings: q.standingsObject, usualSpend: q.usual, recommendation: q.rec, historyRecords: q.historyRecords };
		await client.close();
	} else if (variant === "ref") {
		const q = await runReference(path, nowMs);
		snapshot = { standings: q.standingsObject, usualSpend: q.usual, recommendation: q.rec, historyRecords: q.records };
		extra = { records: q.records, filterCount: q.filterCount, buildMs: q.readMs };
	}
	const selfLoadQueryMs = performance.now() - t0;
	hist.disable();
	return {
		variant,
		size,
		selfLoadQueryMs,
		eventLoopMaxMs: hist.max / 1e6,
		rssPeakMB: rssPeakMB(),
		...extra,
		snapshot,
	};
}

async function runReference(path, nowMs) {
	const hist = monitorEventLoopDelay({ resolution: 1 });
	hist.enable();
	hist.reset();
	const t0 = performance.now();
	const records = [];
	await readLedgerLines(path, 0, (record) => {
		if (record && record.v === 1 && typeof record.at === "string" && Array.isArray(record.labels)) records.push(record);
	});
	const readMs = performance.now() - t0;
	const standings = agentStandings(records, nowMs);
	const usual = usualSpend(records, TARGET_ROLE, TARGET_HARNESS, TARGET_VERSION);
	const standingsObject = serializableStandings(standings);
	const rec = recommendationFrom(standingsObject, 0x1234abcd);
	let filterCount = 0;
	for (const record of records) {
		const eff = record.ranSlot ?? record.slot;
		if (eff !== TARGET_SLOT) continue;
		const age = (nowMs - Date.parse(record.at)) / DAY_MS;
		if (age >= 0 && age <= LATELY_DAYS) filterCount += 1;
	}
	hist.disable();
	return {
		records: records.length,
		readMs,
		queryMs: performance.now() - t0 - readMs,
		totalMs: performance.now() - t0,
		eventLoopMaxMs: hist.max / 1e6,
		rssPeakMB: rssPeakMB(),
		standingsObject,
		usual,
		rec,
		filterCount,
	};
}

async function runWarm(variant, size, dir, nowMs, reps, extraReps) {
	const path = join(dir, LEDGER_FILE);
	const originalSize = statSync(path).size;
	const extraRecords = Array.from({ length: extraReps }, (_, i) => makeRecord(size + i, nowMs + 1000 * (i + 1)));
	const extraLineBytes = extraRecords.map((record) => Buffer.byteLength(`${JSON.stringify(record)}\n`));
	let handle = null;
	let loadInfo = {};
	let updatePhase = null;
	let updateNote = null;
	let sizes = null;
	let equalitySnapshot = null;
	let filterCount = null;
	let snapshotSource = null;
	try {
		if (variant === "v1") {
			const warm = currentQuery(path, nowMs);
			equalitySnapshot = snapshotOf(warm);
			const queryPhase = await measurePhase(() => currentQuery(path, nowMs), reps);
			const filterPhase = await measurePhase(() => currentFilter(path, TARGET_SLOT, nowMs), reps);
			filterCount = filterPhase.last;
			const appendPhase = await measurePhase((i) => ({ bytes: appendLedgerLine(path, extraRecords[i]) }), extraReps);
			updateNote = "no incremental statistics; next query recomputes over the visible history";
			sizes = { ledgerBytes: statSync(path).size };
			sizes.totalBytes = sizes.ledgerBytes;
			return {
				variant, size, reps, extraReps, loadInfo,
				query: phasePublic(queryPhase),
				filter: { ...phasePublic(filterPhase), count: filterCount },
				append: phasePublic(appendPhase),
				updateStats: null, updateNote,
				equalitySnapshot, filterCount, snapshotSource,
				rssPeakMB: rssPeakMB(), rssEndMB: rssNowMB(), sizeOnDisk: sizes,
			};
		}
		if (variant === "v4") {
			const client = new WorkerClient(path, nowMs);
			handle = client;
			await client.start();
			const warm = await client.call({ op: "query" });
			equalitySnapshot = { standings: warm.standingsObject, usualSpend: warm.usual, recommendation: warm.rec, historyRecords: warm.historyRecords };
			const queryPhase = await measureWorkerPhase(client, { op: "query" }, reps);
			const filterPhase = await measureWorkerPhase(client, { op: "filter", slot: TARGET_SLOT }, reps);
			filterCount = filterPhase.last;
			const appendPhase = await measureWorkerPhase(client, (i) => ({ op: "append", record: extraRecords[i] }), extraReps);
			await client.close();
			handle = null;
			updateNote = "no incremental statistics; next worker query recomputes";
			sizes = { ledgerBytes: statSync(path).size };
			sizes.totalBytes = sizes.ledgerBytes;
			return {
				variant, size, reps, extraReps, loadInfo,
				query: phasePublic(queryPhase),
				filter: { ...phasePublic(filterPhase), count: filterCount },
				append: phasePublic(appendPhase),
				updateStats: null, updateNote,
				equalitySnapshot, filterCount, snapshotSource,
				rssPeakMB: rssPeakMB(), rssEndMB: rssNowMB(), sizeOnDisk: sizes,
			};
		}
		if (variant === "v3") {
			const db = openSqlite(dir);
			handle = db;
			const insertStmt = db.prepare(INSERT_SQL);
			const extraParams = extraRecords.map(recordParams);
			const warm = querySqlite(db, nowMs);
			equalitySnapshot = snapshotOf(warm);
			const queryPhase = await measurePhase(() => querySqlite(db, nowMs), reps);
			const filterPhase = await measurePhase(() => filterSqlite(db, TARGET_SLOT, nowMs), reps);
			filterCount = filterPhase.last;
			const appendPhase = await measurePhase((i) => insertStmt.run(...extraParams[i]), extraReps);
			updateNote = "SQLite indexes are maintained by INSERT; no separate stats cache";
			const dbFile = join(dir, DB_FILE);
			const beforeClose = {
				dbBytes: sizeOf(dbFile),
				walBytes: sizeOf(`${dbFile}-wal`),
				shmBytes: sizeOf(`${dbFile}-shm`),
			};
			db.close();
			handle = null;
			const afterClose = {
				dbBytes: sizeOf(dbFile),
				walBytes: sizeOf(`${dbFile}-wal`),
				shmBytes: sizeOf(`${dbFile}-shm`),
			};
			sizes = {
				...beforeClose,
				totalOpenBytes: beforeClose.dbBytes + beforeClose.walBytes + beforeClose.shmBytes,
				afterCloseTotalBytes: afterClose.dbBytes + afterClose.walBytes + afterClose.shmBytes,
				afterClose,
				ledgerBytes: statSync(path).size,
			};
			return {
				variant, size, reps, extraReps, loadInfo,
				query: phasePublic(queryPhase),
				filter: { ...phasePublic(filterPhase), count: filterCount },
				append: phasePublic(appendPhase),
				updateStats: null, updateNote,
				equalitySnapshot, filterCount, snapshotSource,
				rssPeakMB: rssPeakMB(), rssEndMB: rssNowMB(), sizeOnDisk: sizes,
			};
		}
		if (variant === "v2") {
			const loaded = await loadSummary(dir, path);
			const summary = loaded.summary;
			handle = summary;
			loadInfo = {
				rebuilt: loaded.rebuilt,
				advanced: loaded.advanced,
				buildMs: loaded.buildMs ?? null,
				advanceMs: loaded.advanceMs ?? null,
				summaryBytesAtLoad: sizeOf(join(dir, SUMMARY_FILE)),
			};
			const warm = querySummary(summary, nowMs);
			equalitySnapshot = snapshotOf(warm);
			const queryPhase = await measurePhase(() => querySummary(summary, nowMs), reps);
			const filterPhase = await measurePhase(() => filterSummary(summary, TARGET_SLOT, nowMs), reps);
			filterCount = filterPhase.last;
			const appendPhase = await measurePhase((i) => ({ bytes: appendLedgerLine(path, extraRecords[i]) }), extraReps);
			// The ledger was appended above; feed the same events into the atomic sidecar, one persisted update each.
			updatePhase = await measurePhase((i) => updateSummaryOne(dir, path, summary, extraRecords[i], extraLineBytes[i]), extraReps);
			const finalLedgerSize = statSync(path).size;
			sizes = {
				ledgerBytes: finalLedgerSize,
				summaryBytes: sizeOf(join(dir, SUMMARY_FILE)),
			};
			sizes.totalBytes = sizes.ledgerBytes + sizes.summaryBytes;
			const offsetMatchesFile = summary.meta.offset === finalLedgerSize;
			const runsKept = summary.runs.length;
			const recentAllKept = summary.recentAll.length;
			const dimsKeys = {
				slot: Object.keys(summary.dims.slot).length,
				role: Object.keys(summary.dims.role).length,
				model: Object.keys(summary.dims.model).length,
				taskType: Object.keys(summary.dims.taskType).length,
			};
			return {
				variant, size, reps, extraReps, loadInfo,
				query: phasePublic(queryPhase),
				filter: { ...phasePublic(filterPhase), count: filterCount },
				append: phasePublic(appendPhase),
				updateStats: phasePublic(updatePhase),
				updateNote: "summary event update + atomic tmp/rename + offset/fingerprint check",
				equalitySnapshot, filterCount,
				offsetMatchesFile,
				summaryShape: { runsKept, recentAllKept, dimsKeys, defects: Object.keys(summary.defects).length, clean: Object.keys(summary.clean).length, correctedParents: Object.keys(summary.correctedParents).length, usualKeys: Object.keys(summary.usual).length },
				rssPeakMB: rssPeakMB(), rssEndMB: rssNowMB(), sizeOnDisk: sizes,
			};
		}
		throw new Error(`unknown warm variant ${variant}`);
	} finally {
		try {
			if (handle && variant === "v3") handle.close();
		} catch {
			// already closed
		}
		try {
			if (variant === "v4" && handle) await handle.close();
		} catch {
			// already closed
		}
		// Restore the source ledger so later variants in the same size see the immutable dataset.
		try {
			if (statSync(path).size > originalSize) truncateSync(path, originalSize);
		} catch {
			// best effort
		}
	}
}

// ---------------------------------------------------------------- dataset generation

async function generateDataset(dir, n) {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, LEDGER_FILE);
	const out = createWriteStream(path);
	const sizes = [];
	const kinds = {};
	let bytes = 0;
	let active30 = 0;
	let filterCount = 0;
	let minAtMs = Infinity;
	let maxAtMs = -Infinity;
	for (let i = 0; i < n; i++) {
		const atMs = timestampFor(i, n);
		const record = makeRecord(i, atMs);
		const line = `${JSON.stringify(record)}\n`;
		const lineBytes = Buffer.byteLength(line);
		bytes += lineBytes;
		sizes.push(lineBytes);
		kinds[record.kind] = (kinds[record.kind] ?? 0) + 1;
		if (atMs < minAtMs) minAtMs = atMs;
		if (atMs > maxAtMs) maxAtMs = atMs;
		const age = (NOW_MS - atMs) / DAY_MS;
		if (age >= 0 && age <= LATELY_DAYS) active30 += 1;
		const eff = record.ranSlot ?? record.slot;
		if (eff === TARGET_SLOT && age >= 0 && age <= LATELY_DAYS) filterCount += 1;
		if (!out.write(line)) await once(out, "drain");
	}
	await new Promise((resolve, reject) => {
		out.on("error", reject);
		out.end(resolve);
	});
	sizes.sort((a, b) => a - b);
	const spanDays = (maxAtMs - minAtMs) / DAY_MS;
	return {
		records: n,
		bytes,
		avgBytes: Math.round((bytes / n) * 100) / 100,
		p50Bytes: quantile(sizes, 0.5),
		p95Bytes: quantile(sizes, 0.95),
		maxBytes: sizes[sizes.length - 1],
		kinds,
		spanDays: Math.round(spanDays * 100) / 100,
		stepSeconds: Math.round((spanDays * 86400 / Math.max(1, n)) * 1000) / 1000,
		active30,
		filterCountTargetSlot: filterCount,
	};
}

async function realLedgerStats() {
	const candidates = [
		join(dirname(REPO), ".idu", "poda", "delegations.jsonl"),
		...(process.env.USERPROFILE ? [join(process.env.USERPROFILE, ".idu", "poda", "delegations.jsonl")] : []),
		...(process.env.HOME ? [join(process.env.HOME, ".idu", "poda", "delegations.jsonl")] : []),
		join(homedir(), ".idu", "poda", "delegations.jsonl"),
	];
	const p = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
	if (!existsSync(p)) return { path: p, present: false, candidates };
	let lines = 0;
	let minAt = Infinity;
	let maxAt = -Infinity;
	const kinds = {};
	const stream = createReadStream(p, { encoding: "utf8", highWaterMark: 1024 * 1024 });
	const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
	for await (const line of rl) {
		if (!line.trim()) continue;
		lines += 1;
		try {
			const record = JSON.parse(line);
			const at = Date.parse(record.at);
			if (Number.isFinite(at)) {
				if (at < minAt) minAt = at;
				if (at > maxAt) maxAt = at;
			}
			if (record.kind) kinds[record.kind] = (kinds[record.kind] ?? 0) + 1;
		} catch {
			// count the line even if damaged
		}
	}
	const days = Number.isFinite(minAt) && Number.isFinite(maxAt) ? (maxAt - minAt) / DAY_MS : null;
	return {
		path: p,
		present: true,
		lines,
		bytes: statSync(p).size,
		minAt: Number.isFinite(minAt) ? new Date(minAt).toISOString() : null,
		maxAt: Number.isFinite(maxAt) ? new Date(maxAt).toISOString() : null,
		days: days === null ? null : Math.round(days * 100) / 100,
		linesPerDay: days && days > 0 ? Math.round((lines / days) * 10) / 10 : null,
		kinds,
	};
}

// ---------------------------------------------------------------- parent orchestration

function spawnChild(args, timeoutMs) {
	const t0 = performance.now();
	const result = spawnSync(process.execPath, ["--max-old-space-size=4096", SCRIPT, ...args], {
		encoding: "utf8",
		maxBuffer: 128 * 1024 * 1024,
		timeout: timeoutMs,
		windowsHide: true,
	});
	const wallMs = performance.now() - t0;
	let parsed = null;
	let parseError = null;
	const out = (result.stdout ?? "").trim();
	if (out) {
		const lines = out.split(/\r?\n/);
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line.startsWith("{")) continue;
			try {
				parsed = JSON.parse(line);
				break;
			} catch {
				// try earlier line
			}
		}
		if (!parsed) parseError = "no JSON line in stdout";
	}
	const err = result.error ? String(result.error.message ?? result.error) : null;
	const timedOut = !!result.error && (result.error.code === "ETIMEDOUT" || /timed out/i.test(String(result.error.message)));
	return {
		status: result.status,
		signal: result.signal,
		wallMs,
		timedOut,
		error: err,
		parseError,
		stderrTail: (result.stderr ?? "").slice(-1200),
		json: parsed,
	};
}

async function runReferenceChild(size, dir) {
	const res = spawnChild(["--reference", String(size), dir, String(NOW_MS)], 120000);
	if (!res.json || res.status !== 0 || res.timedOut) {
		return { status: res.status, timedOut: res.timedOut, error: res.error ?? res.parseError, wallMs: res.wallMs, stderrTail: res.stderrTail };
	}
	return {
		status: res.status,
		timedOut: false,
		wallMs: res.wallMs,
		...res.json,
		snapshot: {
			standings: res.json.standingsObject,
			usualSpend: res.json.usual,
			recommendation: res.json.rec,
			historyRecords: res.json.records,
		},
	};
}

function summarizeCold(runs) {
	const good = runs.filter((r) => r.res.json && r.res.status === 0 && !r.res.timedOut);
	const walls = runs.map((r) => r.wallMs);
	const self = good.map((r) => r.res.json.selfLoadQueryMs);
	const block = good.map((r) => r.res.json.eventLoopMaxMs);
	const rss = good.map((r) => r.res.json.rssPeakMB);
	const failed = runs.filter((r) => !good.includes(r));
	const first = good[0]?.res.json ?? null;
	return {
		attempts: runs.length,
		ok: good.length,
		wallsMs: summaryStats(walls),
		selfMs: summaryStats(self),
		maxEventLoopMs: block.length ? Math.max(...block) : null,
		rssPeakMB: rss.length ? Math.max(...rss) : null,
		failed: failed.map((f) => ({ wallMs: f.wallMs, status: f.res.status, timedOut: f.res.timedOut, error: f.res.error ?? f.res.parseError, stderrTail: f.res.stderrTail })),
		snapshot: first?.snapshot ?? null,
		childInfo: first ? { rebuilt: first.rebuilt, advanced: first.advanced, buildMs: first.buildMs, advanceMs: first.advanceMs } : null,
	};
}

async function parentMain() {
	const started = new Date().toISOString();
	const tmp = mkdtempSync(join(tmpdir(), "poda-history-bench-"));
	const raw = {
		meta: {
			startedAt: started,
			finishedAt: null,
			script: "scripts/poda-bench/history-bench.mjs",
			node: process.version,
			platform: platform(),
			release: release(),
			cpu: cpus()[0]?.model ?? "unknown",
			cores: cpus().length,
			totalMemGB: Math.round((totalmem() / 1073741824) * 10) / 10,
			seed: SEED,
			now: NOW_ISO,
			targetSlot: TARGET_SLOT,
			targetRole: TARGET_ROLE,
			targetHarness: TARGET_HARNESS,
			targetVersion: TARGET_VERSION,
			reps: REPS,
			coldReps: COLD_REPS,
			extraReps: EXTRA_REPS,
			variantTimeLimitMs: 120000,
			maxOldSpaceMB: 4096,
			method: {
				syntheticTimestamps: "spanDays=max(3, records/350), ending at NOW; step uniform; ~real 350 records/day keeps last-30d active window ~10k records for 100k/1M",
				query: "candidates=agentStandings(history, now); recommendation=shadowChoice(seeded, byRole)+bestByRole; usualSpend(work, pi, v1)",
				filter: "effective slot (ranSlot ?? slot) = work-1 and age in [0,30d], count of all kinds",
				v1: "readPodaDelegations + agentStandings + usualSpend + recommendation, synchronous in main thread (models uncached read path; app listing uses cachedDelegations)",
				v4: "same readPodaDelegations + stats inside one persistent worker_thread; worker receives each query, main thread waits",
				v2: "compact hot window (runs + recent slot entries + evidence maps + usual rings) + dims counters; summary.json written tmp+rename; offset/head/tail fingerprint validated and advanced or rebuilt",
				v3: "one records table in node:sqlite WAL + covering/partial indexes; query uses indexed window/evidence queries then exact standings calculation",
				v1Compare: "v1 only sees the last 2MB tail via readPodaDelegations; ref reads every record and calls current agentStandings/usualSpend; v2/v3 compare to ref, v4 to v1",
			},
		},
		realLedger: null,
		datasets: {},
		results: {},
	};
	raw.realLedger = await realLedgerStats();
	try {
		for (const size of SIZES) {
			const dir = join(tmp, `n${size}`);
			console.error(`[bench] size=${size}: generating`);
			const dataset = await generateDataset(dir, size);
			raw.datasets[String(size)] = dataset;
			const results = {};
			console.error(`[bench] size=${size}: reference`);
			results.reference = await runReferenceChild(size, dir);
			console.error(`[bench] size=${size}: setup/cold/warm v3`);
			results.v3 = { setup: null, cold: [], warm: null };
			{
				const setup = spawnChild(["--setup-v3", dir], 120000);
				results.v3.setup = { ok: setup.status === 0 && !setup.timedOut, wallMs: setup.wallMs, timedOut: setup.timedOut, error: setup.error ?? setup.parseError, json: setup.json, stderrTail: setup.stderrTail };
				if (results.v3.setup.ok) {
					for (let r = 0; r < COLD_REPS; r++) {
						const res = spawnChild(["--cold", "v3", String(size), dir, String(NOW_MS)], 120000);
						results.v3.cold.push({ wallMs: res.wallMs, res });
					}
					const warm = spawnChild(["--warm", "v3", String(size), dir, String(NOW_MS), String(REPS), String(EXTRA_REPS)], 120000);
					results.v3.warm = { ok: warm.status === 0 && !warm.timedOut, wallMs: warm.wallMs, timedOut: warm.timedOut, error: warm.error ?? warm.parseError, json: warm.json, stderrTail: warm.stderrTail };
				}
			}
			console.error(`[bench] size=${size}: setup/cold/warm v2`);
			results.v2 = { setup: null, cold: [], warm: null };
			{
				const setup = spawnChild(["--setup-v2", dir], 120000);
				results.v2.setup = { ok: setup.status === 0 && !setup.timedOut, wallMs: setup.wallMs, timedOut: setup.timedOut, error: setup.error ?? setup.parseError, json: setup.json, stderrTail: setup.stderrTail };
				if (results.v2.setup.ok) {
					for (let r = 0; r < COLD_REPS; r++) {
						const res = spawnChild(["--cold", "v2", String(size), dir, String(NOW_MS)], 120000);
						results.v2.cold.push({ wallMs: res.wallMs, res });
					}
					const warm = spawnChild(["--warm", "v2", String(size), dir, String(NOW_MS), String(REPS), String(EXTRA_REPS)], 120000);
					results.v2.warm = { ok: warm.status === 0 && !warm.timedOut, wallMs: warm.wallMs, timedOut: warm.timedOut, error: warm.error ?? warm.parseError, json: warm.json, stderrTail: warm.stderrTail };
				}
			}
			console.error(`[bench] size=${size}: cold/warm v1`);
			results.v1 = { cold: [], warm: null };
			{
				for (let r = 0; r < COLD_REPS; r++) {
					const res = spawnChild(["--cold", "v1", String(size), dir, String(NOW_MS)], 120000);
					results.v1.cold.push({ wallMs: res.wallMs, res });
				}
				const warm = spawnChild(["--warm", "v1", String(size), dir, String(NOW_MS), String(REPS), String(EXTRA_REPS)], 120000);
				results.v1.warm = { ok: warm.status === 0 && !warm.timedOut, wallMs: warm.wallMs, timedOut: warm.timedOut, error: warm.error ?? warm.parseError, json: warm.json, stderrTail: warm.stderrTail };
			}
			console.error(`[bench] size=${size}: cold/warm v4`);
			results.v4 = { cold: [], warm: null };
			{
				for (let r = 0; r < COLD_REPS; r++) {
					const res = spawnChild(["--cold", "v4", String(size), dir, String(NOW_MS)], 120000);
					results.v4.cold.push({ wallMs: res.wallMs, res });
				}
				const warm = spawnChild(["--warm", "v4", String(size), dir, String(NOW_MS), String(REPS), String(EXTRA_REPS)], 120000);
				results.v4.warm = { ok: warm.status === 0 && !warm.timedOut, wallMs: warm.wallMs, timedOut: warm.timedOut, error: warm.error ?? warm.parseError, json: warm.json, stderrTail: warm.stderrTail };
			}
			for (const key of ["v1", "v2", "v3", "v4"]) {
				if (results[key]) results[key].coldSummary = summarizeCold(results[key].cold ?? []);
			}
			results.equality = buildEquality(results, dataset);
			raw.results[String(size)] = results;
			console.error(`[bench] size=${size}: done, cleaning temp`);
			rmSync(dir, { recursive: true, force: true });
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	raw.meta.finishedAt = new Date().toISOString();
	const outPath = join(REPO, "tmp", "stage4", "history", "history-bench-raw.json");
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, JSON.stringify(raw, null, 1), "utf8");
	console.log(`RAW ${outPath}`);
}

function stableValue(value) {
	if (Array.isArray(value)) return value.map(stableValue);
	if (value && typeof value === "object") {
		const out = {};
		for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
		return out;
	}
	return value;
}
function compareStandingsObjects(aObj, bObj) {
	const a = aObj ?? {};
	const b = bObj ?? {};
	const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
	const mismatches = [];
	let maxNumericDiff = 0;
	for (const slot of keys) {
		if (!a[slot] || !b[slot]) {
			mismatches.push({ slot, field: "<slot>", a: !!a[slot], b: !!b[slot] });
			continue;
		}
		const fields = [...new Set([...Object.keys(a[slot]), ...Object.keys(b[slot])])].sort();
		for (const field of fields) {
			const av = a[slot][field];
			const bv = b[slot][field];
			if (typeof av === "number" && typeof bv === "number") {
				const diff = Math.abs(av - bv);
				if (diff > maxNumericDiff) maxNumericDiff = diff;
				if (diff > 1e-9 && !(Number.isNaN(av) && Number.isNaN(bv))) mismatches.push({ slot, field, a: av, b: bv, diff });
			} else if (av !== bv) {
				if (mismatches.length < 40) mismatches.push({ slot, field, a: av, b: bv });
			}
		}
	}
	return {
		slotsA: Object.keys(a).length,
		slotsB: Object.keys(b).length,
		sameSlots: keys.every((slot) => !!a[slot] === !!b[slot]),
		maxNumericDiff,
		exact: mismatches.length === 0 && maxNumericDiff === 0,
		within1e9: mismatches.length === 0 && maxNumericDiff <= 1e-9,
		mismatchCount: mismatches.length,
		mismatches: mismatches.slice(0, 12),
	};
}
function compareSnapshots(a, b) {
	if (!a || !b) return { missing: !a || !b };
	const sa = a.standings ?? null;
	const sb = b.standings ?? null;
	const standings = compareStandingsObjects(sa, sb);
	const ua = a.usualSpend;
	const ub = b.usualSpend;
	const usualDiff = typeof ua === "number" && typeof ub === "number" ? Math.abs(ua - ub) : ua === ub ? 0 : null;
	const recEqual = JSON.stringify(stableValue(a.recommendation)) === JSON.stringify(stableValue(b.recommendation));
	return {
		standings,
		usualSpend: { a: ua, b: ub, absDiff: usualDiff, equal: ua === ub || (usualDiff !== null && usualDiff <= 1e-9) },
		recommendationEqual: recEqual,
		identicalStandingsJson: JSON.stringify(stableValue(sa)) === JSON.stringify(stableValue(sb)),
	};
}
function snapshotFromCold(v) {
	const first = (v?.cold ?? []).find((entry) => entry.res?.json?.snapshot && entry.res.status === 0 && !entry.res.timedOut);
	return first?.res?.json?.snapshot ?? null;
}
function buildEquality(results, dataset) {
	const ref = results.reference?.snapshot ?? null;
	const v1 = snapshotFromCold(results.v1) ?? results.v1?.warm?.json?.equalitySnapshot ?? null;
	const v2 = snapshotFromCold(results.v2) ?? results.v2?.warm?.json?.equalitySnapshot ?? null;
	const v3 = snapshotFromCold(results.v3) ?? results.v3?.warm?.json?.equalitySnapshot ?? null;
	const v4 = snapshotFromCold(results.v4) ?? results.v4?.warm?.json?.equalitySnapshot ?? null;
	const filter = {
		dataset: dataset.filterCountTargetSlot,
		reference: results.reference?.filterCount ?? null,
		v1: results.v1?.warm?.json?.filterCount ?? null,
		v2: results.v2?.warm?.json?.filterCount ?? null,
		v3: results.v3?.warm?.json?.filterCount ?? null,
		v4: results.v4?.warm?.json?.filterCount ?? null,
	};
	filter.matchesReference = {
		v1: filter.v1 === filter.reference,
		v2: filter.v2 === filter.reference,
		v3: filter.v3 === filter.reference,
		v4: filter.v4 === filter.reference,
		referenceMatchesDataset: filter.reference === filter.dataset,
	};
	return {
		v1_vs_ref: compareSnapshots(v1, ref),
		v2_vs_ref: compareSnapshots(v2, ref),
		v3_vs_ref: compareSnapshots(v3, ref),
		v4_vs_ref: compareSnapshots(v4, ref),
		v4_vs_v1: compareSnapshots(v4, v1),
		v2_vs_v3: compareSnapshots(v2, v3),
		filterCounts: filter,
	};
}

// ---------------------------------------------------------------- child entry points

async function childMain(args) {
	const mode = args[0];
	if (mode === "--setup-v2") {
		const dir = args[1];
		const path = join(dir, LEDGER_FILE);
		const built = await buildSummary(dir, path);
		process.stdout.write(JSON.stringify({
			mode,
			buildMs: built.buildMs,
			summaryBytes: sizeOf(join(dir, SUMMARY_FILE)),
			ledgerBytes: statSync(path).size,
			rssPeakMB: rssPeakMB(),
		}));
		return;
	}
	if (mode === "--setup-v3") {
		const dir = args[1];
		const path = join(dir, LEDGER_FILE);
		const built = await buildSqlite(dir, path);
		const dbFile = join(dir, DB_FILE);
		process.stdout.write(JSON.stringify({
			mode,
			buildMs: built.buildMs,
			dbBytes: sizeOf(dbFile),
			walBytes: sizeOf(`${dbFile}-wal`),
			shmBytes: sizeOf(`${dbFile}-shm`),
			ledgerBytes: statSync(path).size,
			rssPeakMB: rssPeakMB(),
		}));
		return;
	}
	if (mode === "--reference") {
		const size = Number(args[1]);
		const dir = args[2];
		const nowMs = Number(args[3]);
		const result = await runReference(join(dir, LEDGER_FILE), nowMs);
		result.size = size;
		process.stdout.write(JSON.stringify(result));
		return;
	}
	if (mode === "--cold") {
		const [variant, sizeText, dir, nowText] = args.slice(1);
		const result = await runCold(variant, Number(sizeText), dir, Number(nowText));
		process.stdout.write(JSON.stringify(result));
		return;
	}
	if (mode === "--warm") {
		const [variant, sizeText, dir, nowText, repsText, extraText] = args.slice(1);
		const result = await runWarm(variant, Number(sizeText), dir, Number(nowText), Number(repsText), Number(extraText));
		process.stdout.write(JSON.stringify(result));
		return;
	}
	throw new Error(`unknown child mode: ${args.join(" ")}`);
}

if (!isMainThread) {
	workerLoop();
} else {
	const args = process.argv.slice(2);
	if (args[0]?.startsWith("--")) {
		childMain(args).catch((err) => {
			process.stderr.write(`${err?.stack ?? err}\n`);
			process.exitCode = 1;
		});
	} else {
		parentMain().catch((err) => {
			process.stderr.write(`${err?.stack ?? err}\n`);
			process.exitCode = 1;
		});
	}
}





