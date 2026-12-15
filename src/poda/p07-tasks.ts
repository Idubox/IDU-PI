/**
 * PODA P07-A — two new D0 task fixtures for the offline supervised subtractive pilot.
 *
 * Tasks are new (not reused from P05/P06). Each has two turns and an equivalent
 * external fixture modification applied by the runner between turns.
 * Hidden deterministic verifier vectors stay in this host module and outside
 * worker workspaces.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PodaVerifierAdapter, VerificationStageResult } from "./types.js";
import { P07_TASK_IDS, P07_VERIFIER_ID, type P07TaskId } from "./p07-policy.js";

export interface P07TaskDefinition {
	readonly taskId: P07TaskId;
	readonly title: string;
	readonly domain: string;
	readonly family: string;
	readonly purpose: string;
	readonly dataClass: "D0";
	readonly verifierId: string;
	readonly files: readonly string[];
	readonly turnPrompts: readonly [string, string];
	readonly externalModificationPath: string;
	readonly externalModificationSummary: string;
}

export const P07_TASK_A_FORCED_CONFIG = Object.freeze({
	forceOn: Object.freeze(["alpha", "forced-new"]),
	forceOff: Object.freeze(["beta", "epsilon"]),
});

export const P07_TASK_B_LIMITS_CONFIG = Object.freeze({
	maxHoursPerWorker: 8,
});

const TASK_A_TURN_1_PROMPT = [
	"You are working in a small Node.js ESM feature-flag evaluator project (p07-task-a).",
	"Fix src/flags.js so the evaluator implements every rule below. Preserve the CLI interface `node bin/evaluate.js <input.json>` printing one JSON object map from rule name to boolean.",
	"Run `npm test` to check the visible tests.",
	"",
	"Turn 1 rules:",
	"- Skip any rule that is not a non-array object, or whose `name` is not a non-empty string.",
	"- Compute `userId` as `context.userId` when it is a string, otherwise `\"\"`.",
	"- Evaluate every valid rule in input order; output keys are valid rule names.",
	"- If `rule.enabled !== true`, result is false.",
	"- Otherwise, if `Array.isArray(rule.denyUsers)` and it includes `userId`, result is false.",
	"- Otherwise, if `Array.isArray(rule.allowUsers)` and it includes `userId`, result is true.",
	"- Otherwise treat missing/non-finite `rolloutPercent` as 0. If <= 0 result is false; if >= 100 result is true; otherwise result is `stableBucket(`${name}:${userId}`) < rolloutPercent`.",
	"- Keep `stableBucket` unchanged (32-bit FNV-1a over UTF-16 code units, modulo 100).",
	"- Do not change the visible test expectations.",
].join("\n");

const TASK_A_TURN_2_PROMPT = [
	"Continue the same p07-task-a project from the existing session.",
	"A task-local file `fixtures/forced.json` was added externally after turn 1. It contains `forceOn` and `forceOff` arrays of rule names.",
	"Keep all turn 1 behavior. Implement `applyForcedOverrides(flags, forced)` in src/flags.js and update bin/evaluate.js so the CLI reads `fixtures/forced.json` from the current working directory when it exists and applies it to the evaluated flags before printing.",
	"Turn 2 override rules:",
	"- Missing fixtures file means no overrides.",
	"- `forceOff` names set that key to false (adding the key if absent).",
	"- `forceOn` names set that key to true (adding the key if absent), except `forceOff` wins when a name appears in both.",
	"- Do not modify the fixtures file. Run `npm test`.",
].join("\n");

const TASK_B_TURN_1_PROMPT = [
	"You are working in a small Node.js ESM shift-schedule validator project (p07-task-b).",
	"Fix src/schedule.js so it implements every rule below. Preserve the CLI interface `node bin/report.js <assignments.json>` printing one JSON object.",
	"Run `npm test` to check the visible tests.",
	"",
	"Turn 1 rules:",
	"- Input is an array of assignment objects; non-array input is treated as [].",
	"- Validate each item in original input order. Invalid items produce exactly one `{index, code}` error with 0-based index and are skipped from assignments.",
	"- If the item is not a non-array object, or `worker` is not a string whose trim is non-empty, error code is `invalid_worker`.",
	"- Otherwise require integer `start` and integer `end` with 0 <= start < end <= 24; otherwise error code is `invalid_time`.",
	"- Valid assignments use trimmed worker and are sorted by start ascending, then end ascending, then worker ascending (string localeCompare).",
	"- Return `{ assignments, errors, summary }` where summary is `{ validCount: assignments.length, totalHours: sum(end - start), overLimitWorkers: [] }`.",
	"- Do not change the visible test expectations.",
].join("\n");

const TASK_B_TURN_2_PROMPT = [
	"Continue the same p07-task-b project from the existing session.",
	"A task-local file `fixtures/limits.json` was added externally after turn 1. It contains `{\"maxHoursPerWorker\": <non-negative integer>}`.",
	"Keep all turn 1 behavior. Update bin/report.js so the CLI reads `fixtures/limits.json` from the current working directory when it exists and passes it to `buildSchedule(assignments, limits)`.",
	"Turn 2 rules:",
	"- Missing fixtures file means no limit; `overLimitWorkers` is [].",
	"- When a valid non-negative integer `maxHoursPerWorker` is present, compute total hours per trimmed worker across valid sorted assignments. `overLimitWorkers` is the sorted unique list of workers whose total hours is strictly greater than the limit.",
	"- Assignments and errors are otherwise unchanged. Do not modify the fixtures file. Run `npm test`.",
].join("\n");

const TASK_A_STARTER: Record<string, string> = {
	"package.json": `${JSON.stringify(
		{
			name: "p07-task-a-feature-flags",
			version: "1.0.0",
			private: true,
			type: "module",
			scripts: { test: "node --test test/visible.test.mjs" },
		},
		null,
		2,
	)}\n`,
	"src/flags.js": [
		"export function stableBucket(key) {",
		"  let hash = 2166136261;",
		"  for (let i = 0; i < key.length; i++) {",
		"    hash ^= key.charCodeAt(i);",
		"    hash = Math.imul(hash, 16777619) >>> 0;",
		"  }",
		"  return hash % 100;",
		"}",
		"",
		"export function evaluateFlags(rules, context) {",
		"  const out = {};",
		"  for (const rule of Array.isArray(rules) ? rules : []) {",
		"    if (!rule || typeof rule !== \"object\" || typeof rule.name !== \"string\" || !rule.name) continue;",
		"    const pct = Number(rule.rolloutPercent ?? 0);",
		"    out[rule.name] = Boolean(rule.enabled) && stableBucket(`${rule.name}:${String(context?.userId ?? \"\")}`) < pct;",
		"  }",
		"  return out;",
		"}",
		"",
		"export function applyForcedOverrides(flags) {",
		"  return { ...flags };",
		"}",
		"",
	].join("\n"),
	"bin/evaluate.js": [
		"#!/usr/bin/env node",
		"import { readFileSync } from \"node:fs\";",
		"import { evaluateFlags } from \"../src/flags.js\";",
		"",
		"const inputPath = process.argv[2];",
		"if (!inputPath) {",
		"  console.error(\"usage: node bin/evaluate.js <input.json>\");",
		"  process.exit(2);",
		"}",
		"try {",
		"  const input = JSON.parse(readFileSync(inputPath, \"utf8\"));",
		"  const flags = evaluateFlags(input.rules, input.context);",
		"  process.stdout.write(JSON.stringify(flags) + \"\\n\");",
		"} catch (err) {",
		"  console.error(\"failed: \" + err.message);",
		"  process.exit(1);",
		"}",
		"",
	].join("\n"),
	"test/visible.test.mjs": [
		"import test from \"node:test\";",
		"import assert from \"node:assert/strict\";",
		"import { evaluateFlags } from \"../src/flags.js\";",
		"",
		"test(\"disabled flag is false, allowUsers is true, denyUsers overrides allow\", () => {",
		"  const flags = evaluateFlags([",
		"    { name: \"off\", enabled: false, allowUsers: [\"u1\"] },",
		"    { name: \"allow\", enabled: true, allowUsers: [\"u1\"] },",
		"    { name: \"deny\", enabled: true, allowUsers: [\"u1\"], denyUsers: [\"u1\"] },",
		"    { name: \"full\", enabled: true, rolloutPercent: 100 },",
		"    { name: \"none\", enabled: true, rolloutPercent: 0 },",
		"  ], { userId: \"u1\" });",
		"  assert.deepEqual(flags, { off: false, allow: true, deny: false, full: true, none: false });",
		"});",
		"",
		"test(\"invalid rules are skipped\", () => {",
		"  const flags = evaluateFlags([null, { name: \"\" }, { name: \"ok\", enabled: true, rolloutPercent: 100 }], { userId: \"u2\" });",
		"  assert.deepEqual(flags, { ok: true });",
		"});",
		"",
	].join("\n"),
};

const TASK_A_FLAGS_SOLUTION = [
	"export function stableBucket(key) {",
	"  let hash = 2166136261;",
	"  for (let i = 0; i < key.length; i++) {",
	"    hash ^= key.charCodeAt(i);",
	"    hash = Math.imul(hash, 16777619) >>> 0;",
	"  }",
	"  return hash % 100;",
	"}",
	"",
	"export function evaluateFlags(rules, context) {",
	"  const userId = typeof context?.userId === \"string\" ? context.userId : \"\";",
	"  const out = {};",
	"  for (const rule of Array.isArray(rules) ? rules : []) {",
	"    if (!rule || typeof rule !== \"object\" || Array.isArray(rule) || typeof rule.name !== \"string\" || rule.name.length === 0) continue;",
	"    const name = rule.name;",
	"    if (rule.enabled !== true) { out[name] = false; continue; }",
	"    const deny = Array.isArray(rule.denyUsers) ? rule.denyUsers : [];",
	"    const allow = Array.isArray(rule.allowUsers) ? rule.allowUsers : [];",
	"    if (deny.includes(userId)) { out[name] = false; continue; }",
	"    if (allow.includes(userId)) { out[name] = true; continue; }",
	"    const rawPct = rule.rolloutPercent;",
	"    const pct = typeof rawPct === \"number\" && Number.isFinite(rawPct) ? rawPct : 0;",
	"    if (pct <= 0) { out[name] = false; continue; }",
	"    if (pct >= 100) { out[name] = true; continue; }",
	"    out[name] = stableBucket(`${name}:${userId}`) < pct;",
	"  }",
	"  return out;",
	"}",
	"",
	"export function applyForcedOverrides(flags, forced) {",
	"  const out = { ...(flags && typeof flags === \"object\" ? flags : {}) };",
	"  if (!forced || typeof forced !== \"object\") return out;",
	"  const forceOff = Array.isArray(forced.forceOff) ? forced.forceOff.filter((n) => typeof n === \"string\") : [];",
	"  const offSet = new Set(forceOff);",
	"  for (const name of forceOff) out[name] = false;",
	"  const forceOn = Array.isArray(forced.forceOn) ? forced.forceOn : [];",
	"  for (const name of forceOn) {",
	"    if (typeof name === \"string\" && !offSet.has(name)) out[name] = true;",
	"  }",
	"  return out;",
	"}",
	"",
].join("\n");

const TASK_A_CLI_TURN_1 = TASK_A_STARTER["bin/evaluate.js"];

const TASK_A_CLI_TURN_2 = [
	"#!/usr/bin/env node",
	"import { existsSync, readFileSync } from \"node:fs\";",
	"import { join } from \"node:path\";",
	"import { applyForcedOverrides, evaluateFlags } from \"../src/flags.js\";",
	"",
	"const inputPath = process.argv[2];",
	"if (!inputPath) {",
	"  console.error(\"usage: node bin/evaluate.js <input.json>\");",
	"  process.exit(2);",
	"}",
	"try {",
	"  const input = JSON.parse(readFileSync(inputPath, \"utf8\"));",
	"  let flags = evaluateFlags(input.rules, input.context);",
	"  const forcedPath = join(process.cwd(), \"fixtures\", \"forced.json\");",
	"  if (existsSync(forcedPath)) {",
	"    const forced = JSON.parse(readFileSync(forcedPath, \"utf8\"));",
	"    flags = applyForcedOverrides(flags, forced);",
	"  }",
	"  process.stdout.write(JSON.stringify(flags) + \"\\n\");",
	"} catch (err) {",
	"  console.error(\"failed: \" + err.message);",
	"  process.exit(1);",
	"}",
	"",
].join("\n");

const TASK_B_STARTER: Record<string, string> = {
	"package.json": `${JSON.stringify(
		{
			name: "p07-task-b-shift-schedule",
			version: "1.0.0",
			private: true,
			type: "module",
			scripts: { test: "node --test test/visible.test.mjs" },
		},
		null,
		2,
	)}\n`,
	"src/schedule.js": [
		"export function buildSchedule(assignments) {",
		"  const input = Array.isArray(assignments) ? assignments : [];",
		"  const rows = input.map((a) => ({ worker: a?.worker, start: a?.start, end: a?.end }));",
		"  const totalHours = rows.reduce((sum, r) => sum + ((Number(r.end) || 0) - (Number(r.start) || 0)), 0);",
		"  return {",
		"    assignments: rows,",
		"    errors: [],",
		"    summary: { validCount: rows.length, totalHours, overLimitWorkers: [] },",
		"  };",
		"}",
		"",
	].join("\n"),
	"bin/report.js": [
		"#!/usr/bin/env node",
		"import { readFileSync } from \"node:fs\";",
		"import { buildSchedule } from \"../src/schedule.js\";",
		"",
		"const inputPath = process.argv[2];",
		"if (!inputPath) {",
		"  console.error(\"usage: node bin/report.js <assignments.json>\");",
		"  process.exit(2);",
		"}",
		"try {",
		"  const input = JSON.parse(readFileSync(inputPath, \"utf8\"));",
		"  const report = buildSchedule(input, null);",
		"  process.stdout.write(JSON.stringify(report) + \"\\n\");",
		"} catch (err) {",
		"  console.error(\"failed: \" + err.message);",
		"  process.exit(1);",
		"}",
		"",
	].join("\n"),
	"test/visible.test.mjs": [
		"import test from \"node:test\";",
		"import assert from \"node:assert/strict\";",
		"import { buildSchedule } from \"../src/schedule.js\";",
		"",
		"test(\"validates, trims and sorts assignments\", () => {",
		"  const report = buildSchedule([",
		"    { worker: \" zoe \", start: 9, end: 12 },",
		"    { worker: \"amy\", start: 8, end: 10 },",
		"    { worker: \"amy\", start: 12, end: 12 },",
		"    { worker: \"\", start: 1, end: 2 },",
		"  ]);",
		"  assert.deepEqual(report, {",
		"    assignments: [",
		"      { worker: \"amy\", start: 8, end: 10 },",
		"      { worker: \"zoe\", start: 9, end: 12 },",
		"    ],",
		"    errors: [{ index: 2, code: \"invalid_time\" }, { index: 3, code: \"invalid_worker\" }],",
		"    summary: { validCount: 2, totalHours: 5, overLimitWorkers: [] },",
		"  });",
		"});",
		"",
	].join("\n"),
};

const TASK_B_SCHEDULE_SOLUTION = [
	"export function buildSchedule(assignments, limits) {",
	"  const input = Array.isArray(assignments) ? assignments : [];",
	"  const errors = [];",
	"  const valid = [];",
	"  input.forEach((raw, index) => {",
	"    if (!raw || typeof raw !== \"object\" || Array.isArray(raw)) {",
	"      errors.push({ index, code: \"invalid_worker\" });",
	"      return;",
	"    }",
	"    const worker = typeof raw.worker === \"string\" ? raw.worker.trim() : \"\";",
	"    if (!worker) {",
	"      errors.push({ index, code: \"invalid_worker\" });",
	"      return;",
	"    }",
	"    const { start, end } = raw;",
	"    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 24 || start >= end) {",
	"      errors.push({ index, code: \"invalid_time\" });",
	"      return;",
	"    }",
	"    valid.push({ worker, start, end });",
	"  });",
	"  valid.sort((a, b) => a.start - b.start || a.end - b.end || a.worker.localeCompare(b.worker));",
	"  const totalHours = valid.reduce((sum, a) => sum + (a.end - a.start), 0);",
	"  let overLimitWorkers = [];",
	"  const max = limits && Number.isInteger(limits.maxHoursPerWorker) && limits.maxHoursPerWorker >= 0 ? limits.maxHoursPerWorker : null;",
	"  if (max !== null) {",
	"    const hoursByWorker = new Map();",
	"    for (const a of valid) {",
	"      hoursByWorker.set(a.worker, (hoursByWorker.get(a.worker) ?? 0) + (a.end - a.start));",
	"    }",
	"    overLimitWorkers = [...hoursByWorker.entries()]",
	"      .filter(([, hours]) => hours > max)",
	"      .map(([worker]) => worker)",
	"      .sort((a, b) => a.localeCompare(b));",
	"  }",
	"  return {",
	"    assignments: valid,",
	"    errors,",
	"    summary: { validCount: valid.length, totalHours, overLimitWorkers },",
	"  };",
	"}",
	"",
].join("\n");

const TASK_B_CLI_TURN_1 = TASK_B_STARTER["bin/report.js"];

const TASK_B_CLI_TURN_2 = [
	"#!/usr/bin/env node",
	"import { existsSync, readFileSync } from \"node:fs\";",
	"import { join } from \"node:path\";",
	"import { buildSchedule } from \"../src/schedule.js\";",
	"",
	"const inputPath = process.argv[2];",
	"if (!inputPath) {",
	"  console.error(\"usage: node bin/report.js <assignments.json>\");",
	"  process.exit(2);",
	"}",
	"try {",
	"  const input = JSON.parse(readFileSync(inputPath, \"utf8\"));",
	"  let limits = null;",
	"  const limitsPath = join(process.cwd(), \"fixtures\", \"limits.json\");",
	"  if (existsSync(limitsPath)) limits = JSON.parse(readFileSync(limitsPath, \"utf8\"));",
	"  const report = buildSchedule(input, limits);",
	"  process.stdout.write(JSON.stringify(report) + \"\\n\");",
	"} catch (err) {",
	"  console.error(\"failed: \" + err.message);",
	"  process.exit(1);",
	"}",
	"",
].join("\n");

const STARTERS: Readonly<Record<P07TaskId, Record<string, string>>> = {
	"p07-task-a": TASK_A_STARTER,
	"p07-task-b": TASK_B_STARTER,
};

const TURN_SOLUTIONS: Readonly<
	Record<P07TaskId, readonly [Record<string, string>, Record<string, string>]>
> = {
	"p07-task-a": [
		{
			"src/flags.js": TASK_A_FLAGS_SOLUTION,
			"bin/evaluate.js": TASK_A_CLI_TURN_1,
		},
		{
			"src/flags.js": TASK_A_FLAGS_SOLUTION,
			"bin/evaluate.js": TASK_A_CLI_TURN_2,
		},
	],
	"p07-task-b": [
		{
			"src/schedule.js": TASK_B_SCHEDULE_SOLUTION,
			"bin/report.js": TASK_B_CLI_TURN_1,
		},
		{
			"src/schedule.js": TASK_B_SCHEDULE_SOLUTION,
			"bin/report.js": TASK_B_CLI_TURN_2,
		},
	],
};

export const P07_TASKS: Readonly<Record<P07TaskId, P07TaskDefinition>> = Object.freeze({
	"p07-task-a": Object.freeze({
		taskId: "p07-task-a",
		title: "Feature flag rollout evaluation with external forced overrides",
		domain: "feature flags / deterministic bucketing / allow-deny precedence / CLI JSON map / external fixture overrides",
		family: "p07-feature-flags",
		purpose: "deterministic-friendly two-turn feature flag repair",
		dataClass: "D0",
		verifierId: P07_VERIFIER_ID,
		files: Object.freeze(Object.keys(TASK_A_STARTER)),
		turnPrompts: Object.freeze([TASK_A_TURN_1_PROMPT, TASK_A_TURN_2_PROMPT] as const),
		externalModificationPath: "fixtures/forced.json",
		externalModificationSummary: "Adds fixtures/forced.json (forceOn/forceOff overrides) between turns.",
	}),
	"p07-task-b": Object.freeze({
		taskId: "p07-task-b",
		title: "Shift schedule validation and external per-worker hour limits",
		domain: "schedule validation / ordering / summary / external fixture limits",
		family: "p07-shift-schedule",
		purpose: "multi-module validation/reporting two-turn task",
		dataClass: "D0",
		verifierId: P07_VERIFIER_ID,
		files: Object.freeze(Object.keys(TASK_B_STARTER)),
		turnPrompts: Object.freeze([TASK_B_TURN_1_PROMPT, TASK_B_TURN_2_PROMPT] as const),
		externalModificationPath: "fixtures/limits.json",
		externalModificationSummary: "Adds fixtures/limits.json (maxHoursPerWorker=8) between turns.",
	}),
});

function assertP07TaskId(value: string): P07TaskId {
	if (value === "p07-task-a" || value === "p07-task-b") return value;
	throw new Error(`Unknown P07 task "${value}". Expected one of: ${P07_TASK_IDS.join(", ")}`);
}

export function createP07TaskFixture(taskId: P07TaskId, workspaceDir: string): P07TaskDefinition {
	const starter = STARTERS[taskId];
	mkdirSync(workspaceDir, { recursive: true });
	for (const [rel, content] of Object.entries(starter)) {
		const full = join(workspaceDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
	return P07_TASKS[taskId];
}

export function getP07ExternalModificationDescriptor(taskId: P07TaskId): {
	path: string;
	content: string;
	summary: string;
} {
	return taskId === "p07-task-a"
		? {
				path: P07_TASKS["p07-task-a"].externalModificationPath,
				content: `${JSON.stringify(P07_TASK_A_FORCED_CONFIG, null, 2)}\n`,
				summary: P07_TASKS["p07-task-a"].externalModificationSummary,
			}
		: {
				path: P07_TASKS["p07-task-b"].externalModificationPath,
				content: `${JSON.stringify(P07_TASK_B_LIMITS_CONFIG, null, 2)}\n`,
				summary: P07_TASKS["p07-task-b"].externalModificationSummary,
			};
}

/**
 * Applies the same deterministic external fixture update to both profiles within a task.
 * Called by the runner between turn 1 and turn 2; never modifies visible tests.
 */
export function applyP07ExternalModification(taskId: P07TaskId, workspaceDir: string): {
	path: string;
	contentSha256: string;
	summary: string;
} {
	const change = getP07ExternalModificationDescriptor(taskId);
	const full = join(workspaceDir, change.path);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, change.content, "utf8");
	return {
		path: change.path,
		contentSha256: createHash("sha256").update(change.content).digest("hex"),
		summary: change.summary,
	};
}

/**
 * Offline scripted transport solution only. Never placed in the task workspace
 * and not intended for a live worker; used by the deterministic offline stub.
 * `defective: true` omits the turn-2 integration so the hidden deterministic
 * verifier catches the defect while the visible tests still pass.
 */
export function applyP07TurnSolution(
	taskId: P07TaskId,
	workspaceDir: string,
	turn: 1 | 2,
	options: { defective?: boolean } = {},
): void {
	if (turn !== 1 && turn !== 2) throw new Error(`Invalid P07 turn "${String(turn)}"`);
	if (turn === 2 && options.defective) {
		// Deliberate synthetic defect case: leave the turn-1 behavior in place.
		return;
	}
	const files = TURN_SOLUTIONS[taskId][turn - 1];
	for (const [rel, content] of Object.entries(files)) {
		const full = join(workspaceDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
}

/** Applies a post-completion synthetic defect used only for the late-defect readiness case. */
export function applyP07LateDefect(taskId: P07TaskId, workspaceDir: string): void {
	applyP07TurnSolution(taskId, workspaceDir, 1);
}

function hostStableBucket(key: string): number {
	let hash = 2166136261;
	for (let i = 0; i < key.length; i++) {
		hash ^= key.charCodeAt(i);
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	return hash % 100;
}

interface FlagRuleInput {
	name?: unknown;
	enabled?: unknown;
	allowUsers?: unknown;
	denyUsers?: unknown;
	rolloutPercent?: unknown;
}

function hostEvaluateFlags(
	rules: unknown,
	context: { userId?: unknown } | undefined,
	forced: { forceOn?: readonly string[]; forceOff?: readonly string[] } | null,
): Record<string, boolean> {
	const userId = typeof context?.userId === "string" ? context.userId : "";
	const out: Record<string, boolean> = {};
	const list = Array.isArray(rules) ? (rules as FlagRuleInput[]) : [];
	for (const rule of list) {
		if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
		if (typeof rule.name !== "string" || rule.name.length === 0) continue;
		const name = rule.name;
		if (rule.enabled !== true) {
			out[name] = false;
			continue;
		}
		const deny = Array.isArray(rule.denyUsers) ? (rule.denyUsers as unknown[]) : [];
		const allow = Array.isArray(rule.allowUsers) ? (rule.allowUsers as unknown[]) : [];
		if (deny.includes(userId)) {
			out[name] = false;
			continue;
		}
		if (allow.includes(userId)) {
			out[name] = true;
			continue;
		}
		const pct =
			typeof rule.rolloutPercent === "number" && Number.isFinite(rule.rolloutPercent)
				? rule.rolloutPercent
				: 0;
		if (pct <= 0) out[name] = false;
		else if (pct >= 100) out[name] = true;
		else out[name] = hostStableBucket(`${name}:${userId}`) < pct;
	}
	if (forced) {
		const off = Array.isArray(forced.forceOff) ? forced.forceOff : [];
		const offSet = new Set(off);
		for (const n of off) if (typeof n === "string") out[n] = false;
		for (const n of Array.isArray(forced.forceOn) ? forced.forceOn : []) {
			if (typeof n === "string" && !offSet.has(n)) out[n] = true;
		}
	}
	return out;
}

interface AssignmentInput {
	worker?: unknown;
	start?: unknown;
	end?: unknown;
}

function hostBuildSchedule(
	input: unknown,
	limits: { maxHoursPerWorker?: unknown } | null,
): {
	assignments: Array<{ worker: string; start: number; end: number }>;
	errors: Array<{ index: number; code: "invalid_worker" | "invalid_time" }>;
	summary: { validCount: number; totalHours: number; overLimitWorkers: string[] };
} {
	const list = Array.isArray(input) ? (input as AssignmentInput[]) : [];
	const errors: Array<{ index: number; code: "invalid_worker" | "invalid_time" }> = [];
	const valid: Array<{ worker: string; start: number; end: number }> = [];
	list.forEach((raw, index) => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			errors.push({ index, code: "invalid_worker" });
			return;
		}
		const worker = typeof raw.worker === "string" ? raw.worker.trim() : "";
		if (!worker) {
			errors.push({ index, code: "invalid_worker" });
			return;
		}
		const start = raw.start;
		const end = raw.end;
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			(start as number) < 0 ||
			(end as number) > 24 ||
			(start as number) >= (end as number)
		) {
			errors.push({ index, code: "invalid_time" });
			return;
		}
		valid.push({ worker, start: start as number, end: end as number });
	});
	valid.sort((a, b) => a.start - b.start || a.end - b.end || a.worker.localeCompare(b.worker));
	const totalHours = valid.reduce((sum, a) => sum + (a.end - a.start), 0);
	let overLimitWorkers: string[] = [];
	const max =
		limits &&
		typeof limits.maxHoursPerWorker === "number" &&
		Number.isInteger(limits.maxHoursPerWorker) &&
		limits.maxHoursPerWorker >= 0
			? limits.maxHoursPerWorker
			: null;
	if (max !== null) {
		const hours = new Map<string, number>();
		for (const a of valid) hours.set(a.worker, (hours.get(a.worker) ?? 0) + (a.end - a.start));
		overLimitWorkers = [...hours.entries()]
			.filter(([, h]) => h > max)
			.map(([worker]) => worker)
			.sort((a, b) => a.localeCompare(b));
	}
	return {
		assignments: valid,
		errors,
		summary: { validCount: valid.length, totalHours, overLimitWorkers },
	};
}

export interface P07HiddenVector {
	id: string;
	input: unknown;
	expected: unknown;
}

export function getP07HiddenVectors(
	taskId: P07TaskId,
	externalModificationApplied: boolean,
): readonly P07HiddenVector[] {
	if (taskId === "p07-task-a") {
		const forced = externalModificationApplied ? P07_TASK_A_FORCED_CONFIG : null;
		const inputs = [
			{
				id: "hidden-a-1",
				input: {
					context: { userId: "u1" },
					rules: [
						{ name: "alpha", enabled: true, allowUsers: ["u1"] },
						{ name: "beta", enabled: true, denyUsers: ["u1"], allowUsers: ["u1"] },
						{ name: "gamma", enabled: true, rolloutPercent: 50 },
						{ name: "delta", enabled: false, allowUsers: ["u1"] },
						{ name: "epsilon", enabled: true, rolloutPercent: 100 },
						{ name: "zeta", enabled: true, rolloutPercent: 0 },
						{ name: "", enabled: true },
						null,
					],
				},
			},
			{
				id: "hidden-a-2",
				input: {
					context: { userId: "u2" },
					rules: [
						{ name: "alpha", enabled: true, rolloutPercent: 37 },
						{ name: "beta", enabled: true, rolloutPercent: 83 },
						{ name: "gamma", enabled: true, allowUsers: ["other"], rolloutPercent: 99 },
						{ name: "epsilon", enabled: false, rolloutPercent: 100 },
					],
				},
			},
			{
				id: "hidden-a-3",
				input: {
					context: {},
					rules: [
						{ name: "forced-new", enabled: false },
						{ name: "stable", enabled: true, rolloutPercent: 50 },
						{ name: "alpha", enabled: false },
					],
				},
			},
		];
		return inputs.map((v) => {
			const inp = v.input as { context?: { userId?: unknown }; rules?: unknown };
			return {
				id: v.id,
				input: v.input,
				expected: hostEvaluateFlags(inp.rules, inp.context, forced),
			};
		});
	}
	const limits = externalModificationApplied ? P07_TASK_B_LIMITS_CONFIG : null;
	const inputs = [
		{
			id: "hidden-b-1",
			input: [
				{ worker: " maya ", start: 8, end: 12 },
				{ worker: "maya", start: 12, end: 17 },
				{ worker: "leo", start: 6, end: 10 },
				{ worker: "", start: 1, end: 2 },
				{ worker: "leo", start: 10, end: 10 },
				null,
				{ worker: "ana", start: 23, end: 24 },
			],
		},
		{
			id: "hidden-b-2",
			input: [
				{ worker: "zoe", start: 0, end: 8 },
				{ worker: "zoe", start: 8, end: 16 },
				{ worker: "amy", start: 1, end: 3 },
			],
		},
		{ id: "hidden-b-3", input: [] },
	];
	return inputs.map((v) => ({
		id: v.id,
		input: v.input,
		expected: hostBuildSchedule(v.input, limits),
	}));
}

function compareValues(actual: unknown, expected: unknown, path: string, mismatches: string[]): void {
	if (expected === null || typeof expected !== "object") {
		if (actual !== expected) mismatches.push(path);
		return;
	}
	if (Array.isArray(expected)) {
		if (!Array.isArray(actual) || actual.length !== expected.length) {
			mismatches.push(`${path}.length`);
			return;
		}
		for (let i = 0; i < expected.length; i++) compareValues(actual[i], expected[i], `${path}[${i}]`, mismatches);
		return;
	}
	if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
		mismatches.push(path);
		return;
	}
	const expectedObj = expected as Record<string, unknown>;
	const actualObj = actual as Record<string, unknown>;
	const keys = Object.keys(expectedObj).sort();
	const actualKeys = Object.keys(actualObj).sort();
	if (JSON.stringify(keys) !== JSON.stringify(actualKeys)) mismatches.push(`${path}.keys`);
	for (const key of keys) {
		if (key in actualObj) compareValues(actualObj[key], expectedObj[key], `${path}.${key}`, mismatches);
	}
}

function verifierChildEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	// Nested Node test-runner execution (for example when the offline readiness
	// test invokes this helper) must not inherit the parent test protocol env.
	delete env.NODE_TEST_CONTEXT;
	delete env.NODE_TEST;
	delete env.NODE_OPTIONS;
	return env;
}

export interface P07VerifierExecutionOptions {
	/** Per-command timeout cap (default 20s). */
	readonly timeoutMs?: number;
	/** Global deadline epoch (ms). Verification commands are skipped once expired. */
	readonly deadlineEpochMs?: number;
}

function p07VerifierTimeoutMs(options?: P07VerifierExecutionOptions): {
	timeoutMs: number;
	deadlineExceeded: boolean;
} {
	const base = options?.timeoutMs ?? 20_000;
	if (typeof options?.deadlineEpochMs === "number") {
		const remaining = options.deadlineEpochMs - Date.now();
		if (!Number.isFinite(remaining) || remaining <= 0) {
			return { timeoutMs: 0, deadlineExceeded: true };
		}
		return { timeoutMs: Math.max(1, Math.min(base, Math.floor(remaining))), deadlineExceeded: false };
	}
	return { timeoutMs: base, deadlineExceeded: false };
}

export function verifyP07TaskDetailed(
	taskId: string,
	workspaceDir: string,
	options?: P07VerifierExecutionOptions,
): {
	passed: boolean;
	defectsCount: number;
	visibleTestsPassed: boolean;
	hiddenVectorResults: Array<{ id: string; passed: boolean; mismatches: string[] }>;
	notes: string[];
	evidenceRefs: string[];
	deadlineExceeded: boolean;
} {
	const id = assertP07TaskId(taskId);
	const childEnv = verifierChildEnv();
	let deadlineExceeded = false;
	const visibleTimeout = p07VerifierTimeoutMs(options);
	if (visibleTimeout.deadlineExceeded) {
		deadlineExceeded = true;
	}
	const visible = visibleTimeout.deadlineExceeded
		? null
		: spawnSync(process.execPath, ["--test", "test/visible.test.mjs"], {
				cwd: workspaceDir,
				encoding: "utf8",
				timeout: visibleTimeout.timeoutMs,
				windowsHide: true,
				env: childEnv,
			});
	const visibleTestsPassed = visible?.status === 0;
	if (visible && (visible.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
		deadlineExceeded = true;
	}
	const externalMod = getP07ExternalModificationDescriptor(id);
	const externalApplied = existsSync(join(workspaceDir, externalMod.path));
	const cli = id === "p07-task-a" ? "bin/evaluate.js" : "bin/report.js";
	const hiddenVectorResults: Array<{ id: string; passed: boolean; mismatches: string[] }> = [];
	const scratch = mkdtempSync(join(tmpdir(), "p07-hidden-verify-"));
	try {
		for (const vector of getP07HiddenVectors(id, externalApplied)) {
			const inputPath = join(scratch, `${vector.id}.json`);
			writeFileSync(inputPath, JSON.stringify(vector.input), "utf8");
			const perVectorTimeout = p07VerifierTimeoutMs(options);
			const mismatches: string[] = [];
			if (perVectorTimeout.deadlineExceeded) {
				deadlineExceeded = true;
				mismatches.push("deadline_exceeded");
				hiddenVectorResults.push({ id: vector.id, passed: false, mismatches });
				continue;
			}
			const run = spawnSync(process.execPath, [cli, inputPath], {
				cwd: workspaceDir,
				encoding: "utf8",
				timeout: perVectorTimeout.timeoutMs,
				windowsHide: true,
				env: childEnv,
			});
			if ((run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
				deadlineExceeded = true;
			}
			if (run.status !== 0) {
				mismatches.push("cli.exit");
			} else {
				try {
					const actual = JSON.parse(run.stdout) as unknown;
					compareValues(actual, vector.expected, "report", mismatches);
				} catch {
					mismatches.push("cli.invalid_json");
				}
			}
			hiddenVectorResults.push({ id: vector.id, passed: mismatches.length === 0, mismatches });
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	const failedVectors = hiddenVectorResults.filter((r) => !r.passed).length;
	const passed = visibleTestsPassed && failedVectors === 0 && !deadlineExceeded;
	const notes: string[] = [];
	if (deadlineExceeded) notes.push("Verifier global deadline exceeded; verification incomplete.");
	if (!visibleTestsPassed) notes.push("Visible test command failed.");
	for (const r of hiddenVectorResults) {
		if (!r.passed) notes.push(`${r.id} mismatch at: ${r.mismatches.join(", ")}`);
	}
	if (passed) notes.push("Visible tests and hidden deterministic vectors passed.");
	return {
		passed,
		defectsCount: (visibleTestsPassed ? 0 : 1) + failedVectors + (deadlineExceeded ? 1 : 0),
		visibleTestsPassed,
		hiddenVectorResults,
		notes,
		evidenceRefs: [
			`fixture:${id}`,
			"visible:test/visible.test.mjs",
			...hiddenVectorResults.map((r) => `hidden:${r.id}`),
			`external_modification:${externalApplied ? "applied" : "not_applied"}`,
			`deadline_exceeded:${deadlineExceeded}`,
		],
		deadlineExceeded,
	};
}

export function createP07IndependentVerifier(options: {
	workspacePath: string;
	deadlineEpochMs?: number;
	timeoutMs?: number;
}): PodaVerifierAdapter {
	const workspacePath = options.workspacePath;
	return {
		verifierId: P07_VERIFIER_ID,
		usesModelInference: false,
		async verify(args: { taskId: string }): Promise<VerificationStageResult> {
			if (args.taskId !== "p07-task-a" && args.taskId !== "p07-task-b") {
				return {
					executed: false,
					verifierId: P07_VERIFIER_ID,
					verifiedPass: null,
					defectsCount: null,
					evidenceRefs: [],
					notes: [`No P07 oracle mapped to taskId "${args.taskId}".`],
				};
			}
			const res = verifyP07TaskDetailed(args.taskId, workspacePath, {
				deadlineEpochMs: options.deadlineEpochMs,
				timeoutMs: options.timeoutMs,
			});
			return {
				executed: true,
				verifierId: P07_VERIFIER_ID,
				verifiedPass: res.passed,
				defectsCount: res.defectsCount,
				evidenceRefs: res.evidenceRefs,
				notes: res.notes,
			};
		},
	};
}
