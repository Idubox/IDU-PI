/**
 * PODA P07.3 — shared baseline + cumulative block budget/quota ledger.
 *
 * Consolidation boundary: this module is experiment-agnostic and is reused by
 * P07 live controls and future mission contracts. One ledger is established
 * once per block, persisted with integrity checking, and never reset between
 * task-runs. It fails closed on ambiguous measurements, unreconciled quota
 * window resets, incomplete records or corrupted/tampered files.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { QuotaSnapshot } from "../types.js";
import { readJsonAtomicWithIntegrity, writeJsonAtomic } from "./stores.js";

export interface PodaQuotaBaseline {
	readonly capturedAt: string;
	readonly remaining5hPct: number | null;
	readonly remainingWeeklyPct: number | null;
	readonly resetsAt5h: string | null;
	readonly resetsAtWeekly: string | null;
}

export interface PodaProviderUsagePp {
	shortPp: number | null;
	weeklyPp: number | null;
}

export interface PodaCumulativeBlockUsage {
	taskRunsStarted: number;
	turnsStarted: number;
	generativeProcesses: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	nativeActivityEvents: number;
	additionalUsd: number;
	providerUsagePp: Record<string, PodaProviderUsagePp>;
}

export interface PodaBudgetLedgerIssues {
	ambiguousMeasurements: string[];
	unreconciledWindowResets: string[];
	incompleteRecords: string[];
}

export interface PodaBudgetLedgerState {
	readonly schemaVersion: 1;
	readonly ledgerId: string;
	readonly baseline: {
		readonly establishedAt: string;
		readonly label: string;
		readonly budgetSha256: string | null;
		readonly quota: PodaQuotaBaseline | null;
	} | null;
	usage: PodaCumulativeBlockUsage;
	issues: PodaBudgetLedgerIssues;
	updatedAt: string | null;
}

export interface PodaBudgetShape {
	readonly additionalUsd: number;
	readonly reserve5hPct: number;
	readonly reserveWeeklyPct: number;
	readonly providerCapsPerBlock: Readonly<Record<string, { readonly max5hPp: number; readonly maxWeeklyPp: number }>>;
	readonly block: {
		readonly maxTaskRuns: number;
		readonly maxTurns: number;
		readonly maxGenerativeProcesses: number;
		readonly maxGrossTokens: number;
		readonly maxNewTokens: number;
		readonly maxWallClockMs: number;
		readonly maxNativeActivityEvents: number;
	};
	readonly taskRun: {
		readonly maxTurns: number;
		readonly maxGenerativeProcesses: number;
		readonly maxGrossTokens: number;
		readonly maxNewTokens: number;
		readonly maxWallClockMs: number;
		readonly maxNativeActivityEvents: number;
		readonly additionalUsd: number;
	};
}

export type PodaUsageDelta = Partial<Omit<PodaCumulativeBlockUsage, "providerUsagePp">> & {
	readonly providerUsagePpDelta?: Readonly<Record<string, { shortPp: number | null; weeklyPp: number | null }>>;
};

export function createEmptyPodaCumulativeUsage(): PodaCumulativeBlockUsage {
	return {
		taskRunsStarted: 0,
		turnsStarted: 0,
		generativeProcesses: 0,
		grossTokens: 0,
		newTokens: 0,
		wallClockMs: 0,
		nativeActivityEvents: 0,
		additionalUsd: 0,
		providerUsagePp: {},
	};
}

export function createPodaBudgetLedger(params: {
	readonly ledgerId: string;
	readonly label: string;
	readonly establishedAt: string;
	readonly budgetSha256?: string | null;
	readonly quotaBaseline: PodaQuotaBaseline | null;
	readonly providers?: readonly string[];
}): PodaBudgetLedgerState {
	const usage = createEmptyPodaCumulativeUsage();
	for (const provider of params.providers ?? []) {
		usage.providerUsagePp[provider] = { shortPp: 0, weeklyPp: 0 };
	}
	return {
		schemaVersion: 1,
		ledgerId: params.ledgerId,
		baseline: {
			establishedAt: params.establishedAt,
			label: params.label,
			budgetSha256: params.budgetSha256 ?? null,
			quota: params.quotaBaseline,
		},
		usage,
		issues: {
			ambiguousMeasurements: [],
			unreconciledWindowResets: [],
			incompleteRecords: [],
		},
		updatedAt: params.establishedAt,
	};
}

export function savePodaBudgetLedger(
	filePath: string,
	ledger: PodaBudgetLedgerState,
	nowIso?: string,
): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const toWrite: PodaBudgetLedgerState = {
		...ledger,
		updatedAt: nowIso ?? ledger.updatedAt,
	};
	writeJsonAtomic(filePath, toWrite);
}

export function loadPodaBudgetLedger(filePath: string): {
	ledger: PodaBudgetLedgerState | null;
	corrupted: boolean;
	error?: string;
} {
	if (!existsSync(filePath)) return { ledger: null, corrupted: false };
	const read = readJsonAtomicWithIntegrity<PodaBudgetLedgerState>(filePath);
	if (read.corrupted) {
		return {
			ledger: null,
			corrupted: true,
			error: read.error ?? "corrupted cumulative budget ledger",
		};
	}
	if (!read.data) return { ledger: null, corrupted: false };
	const d = read.data;
	if (d.schemaVersion !== 1 || typeof d.ledgerId !== "string" || !d.usage || !Array.isArray(d.issues?.ambiguousMeasurements)) {
		return { ledger: null, corrupted: true, error: "malformed cumulative budget ledger payload" };
	}
	return { ledger: d, corrupted: false };
}

export function loadPodaBudgetLedgerOrThrow(filePath: string): PodaBudgetLedgerState | null {
	const res = loadPodaBudgetLedger(filePath);
	if (res.corrupted) {
		throw new Error(
			`Corrupted cumulative budget ledger at "${filePath}" (${res.error ?? "integrity failure"}); failing closed to avoid resetting authorized budget.`,
		);
	}
	return res.ledger;
}

export function initializePodaBudgetLedger(
	filePath: string,
	params: Parameters<typeof createPodaBudgetLedger>[0],
): { ledger: PodaBudgetLedgerState; created: boolean } {
	const existing = loadPodaBudgetLedgerOrThrow(filePath);
	if (existing) {
		if (existing.ledgerId !== params.ledgerId) {
			throw new Error(
				`Existing budget ledger belongs to "${existing.ledgerId}", refusing to reset/replace it with "${params.ledgerId}".`,
			);
		}
		return { ledger: existing, created: false };
	}
	const ledger = createPodaBudgetLedger(params);
	savePodaBudgetLedger(filePath, ledger, params.establishedAt);
	return { ledger, created: true };
}

export function quotaBaselineFromSnapshot(snapshot: QuotaSnapshot | null | undefined): PodaQuotaBaseline {
	const windows = readPodaQuotaWindows(snapshot, snapshot?.harness ?? "");
	return {
		capturedAt: snapshot?.capturedAt ?? new Date(0).toISOString(),
		remaining5hPct: windows.remaining5hPct,
		remainingWeeklyPct: windows.remainingWeeklyPct,
		resetsAt5h: windows.resetsAt5h,
		resetsAtWeekly: windows.resetsAtWeekly,
	};
}

export function readPodaQuotaWindows(
	quota: QuotaSnapshot | null | undefined,
	expectedHarness: string,
): {
	remaining5hPct: number | null;
	remainingWeeklyPct: number | null;
	resetsAt5h: string | null;
	resetsAtWeekly: string | null;
	fresh: boolean;
	reasons: string[];
} {
	const reasons: string[] = [];
	if (!quota) {
		return {
			remaining5hPct: null,
			remainingWeeklyPct: null,
			resetsAt5h: null,
			resetsAtWeekly: null,
			fresh: false,
			reasons: ["quota snapshot missing"],
		};
	}
	if (expectedHarness && quota.harness !== expectedHarness) {
		reasons.push(`expected quota harness ${expectedHarness}, got ${quota.harness}`);
	}
	if (quota.stale) reasons.push("quota snapshot is stale (fail closed)");
	if (quota.unknownReason !== null) reasons.push(`quota snapshot unknown: ${quota.unknownReason}`);
	let remaining5hPct: number | null = null;
	let remainingWeeklyPct: number | null = null;
	let resetsAt5h: string | null = null;
	let resetsAtWeekly: string | null = null;
	for (const meter of Object.values(quota.meters ?? {})) {
		const w5 = meter.windows?.["5h"];
		if (typeof w5?.remainingPercent === "number") {
			if (remaining5hPct === null || w5.remainingPercent < remaining5hPct) {
				remaining5hPct = w5.remainingPercent;
				resetsAt5h = w5.resetsAt ?? null;
			}
		}
		const wk = meter.windows?.week;
		if (typeof wk?.remainingPercent === "number") {
			if (remainingWeeklyPct === null || wk.remainingPercent < remainingWeeklyPct) {
				remainingWeeklyPct = wk.remainingPercent;
				resetsAtWeekly = wk.resetsAt ?? null;
			}
		}
	}
	if (remaining5hPct === null) reasons.push("short-window remaining percent unknown (fail closed)");
	if (remainingWeeklyPct === null) reasons.push("weekly remaining percent unknown (fail closed)");
	return {
		remaining5hPct,
		remainingWeeklyPct,
		resetsAt5h,
		resetsAtWeekly,
		fresh: !quota.stale && quota.unknownReason === null && (!expectedHarness || quota.harness === expectedHarness),
		reasons,
	};
}

export function addPodaBudgetIssue(
	ledger: PodaBudgetLedgerState,
	kind: keyof PodaBudgetLedgerIssues,
	reason: string,
): PodaBudgetLedgerState {
	const value = reason.trim();
	if (!value) return ledger;
	const current = ledger.issues[kind];
	if (current.includes(value)) return ledger;
	return {
		...ledger,
		issues: {
			...ledger.issues,
			[kind]: [...current, value],
		},
	};
}

export function recordPodaBudgetUsageDelta(
	ledger: PodaBudgetLedgerState,
	delta: PodaUsageDelta,
): PodaBudgetLedgerState {
	const providerUsagePp: Record<string, PodaProviderUsagePp> = {
		...ledger.usage.providerUsagePp,
	};
	for (const [provider, pp] of Object.entries(delta.providerUsagePpDelta ?? {})) {
		const prev = providerUsagePp[provider] ?? { shortPp: 0, weeklyPp: 0 };
		providerUsagePp[provider] = {
			shortPp:
				prev.shortPp === null || pp.shortPp === null
					? null
					: Math.round((prev.shortPp + pp.shortPp) * 100) / 100,
			weeklyPp:
				prev.weeklyPp === null || pp.weeklyPp === null
					? null
					: Math.round((prev.weeklyPp + pp.weeklyPp) * 100) / 100,
		};
	}
	return {
		...ledger,
		usage: {
			...ledger.usage,
			taskRunsStarted: ledger.usage.taskRunsStarted + (delta.taskRunsStarted ?? 0),
			turnsStarted: ledger.usage.turnsStarted + (delta.turnsStarted ?? 0),
			generativeProcesses: ledger.usage.generativeProcesses + (delta.generativeProcesses ?? 0),
			grossTokens: ledger.usage.grossTokens + (delta.grossTokens ?? 0),
			newTokens: ledger.usage.newTokens + (delta.newTokens ?? 0),
			wallClockMs: ledger.usage.wallClockMs + (delta.wallClockMs ?? 0),
			nativeActivityEvents:
				ledger.usage.nativeActivityEvents + (delta.nativeActivityEvents ?? 0),
			additionalUsd: ledger.usage.additionalUsd + (delta.additionalUsd ?? 0),
			providerUsagePp,
		},
	};
}

export function evaluatePodaBudgetIssues(ledger: PodaBudgetLedgerState): string[] {
	const reasons: string[] = [];
	if (!ledger.baseline) reasons.push("block budget baseline not established");
	if (ledger.issues.ambiguousMeasurements.length > 0) {
		reasons.push(
			`ambiguous measurements: ${ledger.issues.ambiguousMeasurements.join("; ")}`,
		);
	}
	if (ledger.issues.unreconciledWindowResets.length > 0) {
		reasons.push(
			`unreconciled quota window resets: ${ledger.issues.unreconciledWindowResets.join("; ")}`,
		);
	}
	if (ledger.issues.incompleteRecords.length > 0) {
		reasons.push(`incomplete records: ${ledger.issues.incompleteRecords.join("; ")}`);
	}
	return reasons;
}

export function evaluatePodaBudgetCaps(
	usage: PodaCumulativeBlockUsage,
	budget: PodaBudgetShape,
	provider?: string,
): string[] {
	const reasons: string[] = [];
	const b = budget.block;
	if (usage.taskRunsStarted > b.maxTaskRuns) {
		reasons.push(`block.maxTaskRuns ${usage.taskRunsStarted}>${b.maxTaskRuns}`);
	}
	if (usage.turnsStarted > b.maxTurns) {
		reasons.push(`block.maxTurns ${usage.turnsStarted}>${b.maxTurns}`);
	}
	if (usage.generativeProcesses > b.maxGenerativeProcesses) {
		reasons.push(
			`block.maxGenerativeProcesses ${usage.generativeProcesses}>${b.maxGenerativeProcesses}`,
		);
	}
	if (usage.grossTokens > b.maxGrossTokens) {
		reasons.push(`block.maxGrossTokens ${usage.grossTokens}>${b.maxGrossTokens}`);
	}
	if (usage.newTokens > b.maxNewTokens) {
		reasons.push(`block.maxNewTokens ${usage.newTokens}>${b.maxNewTokens}`);
	}
	if (usage.wallClockMs > b.maxWallClockMs) {
		reasons.push(`block.maxWallClockMs ${usage.wallClockMs}>${b.maxWallClockMs}`);
	}
	if (usage.nativeActivityEvents > b.maxNativeActivityEvents) {
		reasons.push(
			`block.maxNativeActivityEvents ${usage.nativeActivityEvents}>${b.maxNativeActivityEvents}`,
		);
	}
	if (usage.additionalUsd !== budget.additionalUsd) {
		reasons.push(`block.additionalUsd ${usage.additionalUsd} must be ${budget.additionalUsd}`);
	}
	const providers = provider ? [provider] : Object.keys(budget.providerCapsPerBlock);
	for (const p of providers) {
		const cap = budget.providerCapsPerBlock[p];
		if (!cap) continue;
		const used = usage.providerUsagePp[p] ?? { shortPp: 0, weeklyPp: 0 };
		if (used.shortPp === null || used.weeklyPp === null) {
			reasons.push(`${p} provider quota usage unknown (fail closed)`);
			continue;
		}
		if (used.shortPp < 0 || used.weeklyPp < 0) {
			reasons.push(`${p} provider quota usage negative/ambiguous`);
		}
		if (used.shortPp > cap.max5hPp) {
			reasons.push(`${p} block short-window cap exceeded (${used.shortPp}>${cap.max5hPp})`);
		}
		if (used.weeklyPp > cap.maxWeeklyPp) {
			reasons.push(`${p} block weekly cap exceeded (${used.weeklyPp}>${cap.maxWeeklyPp})`);
		}
	}
	return reasons;
}

export function evaluatePodaBudgetStart(params: {
	readonly ledger: PodaBudgetLedgerState;
	readonly budget: PodaBudgetShape;
	readonly quota: QuotaSnapshot | null | undefined;
	readonly quotaHarness: string;
	readonly provider: string;
}): { allowed: boolean; reasons: string[] } {
	const reasons: string[] = [...evaluatePodaBudgetIssues(params.ledger)];
	const u = params.ledger.usage;
	const b = params.budget.block;
	if (u.taskRunsStarted >= b.maxTaskRuns) {
		reasons.push(`block.maxTaskRuns reached (${u.taskRunsStarted}/${b.maxTaskRuns})`);
	}
	if (u.turnsStarted >= b.maxTurns) {
		reasons.push(`block.maxTurns reached (${u.turnsStarted}/${b.maxTurns})`);
	}
	if (u.generativeProcesses >= b.maxGenerativeProcesses) {
		reasons.push("block.maxGenerativeProcesses reached");
	}
	if (u.grossTokens >= b.maxGrossTokens) reasons.push("block.maxGrossTokens reached");
	if (u.newTokens >= b.maxNewTokens) reasons.push("block.maxNewTokens reached");
	if (u.wallClockMs >= b.maxWallClockMs) reasons.push("block.maxWallClockMs reached");
	if (u.nativeActivityEvents >= b.maxNativeActivityEvents) {
		reasons.push("block.maxNativeActivityEvents reached");
	}
	if (u.additionalUsd !== params.budget.additionalUsd) {
		reasons.push("additional USD outlay must remain 0");
	}
	const q = readPodaQuotaWindows(params.quota, params.quotaHarness);
	if (!q.fresh) reasons.push(...q.reasons);
	const cap = params.budget.providerCapsPerBlock[params.provider];
	const used = u.providerUsagePp[params.provider] ?? { shortPp: 0, weeklyPp: 0 };
	if (!cap) {
		reasons.push(`no provider quota cap configured for ${params.provider}`);
	} else if (used.shortPp === null || used.weeklyPp === null) {
		reasons.push(`${params.provider} quota usage unknown (fail closed)`);
	} else {
		if (used.shortPp < 0 || used.weeklyPp < 0) {
			reasons.push(`${params.provider} quota usage negative/ambiguous`);
		}
		if (used.shortPp >= cap.max5hPp) {
			reasons.push(`${params.provider} block short-window cap already reached`);
		}
		if (used.weeklyPp >= cap.maxWeeklyPp) {
			reasons.push(`${params.provider} block weekly cap already reached`);
		}
		if (q.remaining5hPct !== null && q.remainingWeeklyPct !== null) {
			const remainingAllowanceShort = Math.max(0, cap.max5hPp - used.shortPp);
			const remainingAllowanceWeekly = Math.max(0, cap.maxWeeklyPp - used.weeklyPp);
			if (q.remaining5hPct - remainingAllowanceShort < params.budget.reserve5hPct) {
				reasons.push(
					`${params.provider} short-window reserve margin insufficient for remaining block allowance`,
				);
			}
			if (q.remainingWeeklyPct - remainingAllowanceWeekly < params.budget.reserveWeeklyPct) {
				reasons.push(
					`${params.provider} weekly reserve margin insufficient for remaining block allowance`,
				);
			}
		}
	}
	return { allowed: reasons.length === 0, reasons: [...new Set(reasons)] };
}

/**
 * Reconciles a before/after quota observation. Any increase (window reset) or
 * uncertain attribution is marked unreconciled unless an explicit, bounded
 * reset reconciliation was supplied by the host (not by an executor/worker).
 */
export function reconcilePodaQuotaWindowTransition(params: {
	readonly before: QuotaSnapshot | null | undefined;
	readonly after: QuotaSnapshot | null | undefined;
	readonly expectedHarness: string;
	readonly attributionStatus?: string | null;
	readonly explicitResetReconciliation?: {
		readonly reconciled: true;
		readonly reason: string;
	} | null;
}): { reasons: string[]; unreconciledReset: boolean; ambiguous: boolean } {
	const reasons: string[] = [];
	let unreconciledReset = false;
	let ambiguous = false;
	const before = readPodaQuotaWindows(params.before, params.expectedHarness);
	const after = readPodaQuotaWindows(params.after, params.expectedHarness);
	if (!params.before || !params.after) {
		reasons.push("quota transition observation incomplete");
		ambiguous = true;
	}
	if (!before.fresh) reasons.push(...before.reasons.map((r) => `before: ${r}`));
	if (!after.fresh) reasons.push(...after.reasons.map((r) => `after: ${r}`));
	const status = params.attributionStatus ?? "";
	if (
		status === "window_reset_unattributable" ||
		status === "anomalous_timestamp_shift_unattributable" ||
		status === "telemetry_insufficient"
	) {
		reasons.push(`quota attribution uncertain: ${status}`);
		ambiguous = true;
	}
	if (
		before.remaining5hPct !== null &&
		after.remaining5hPct !== null &&
		after.remaining5hPct > before.remaining5hPct
	) {
		unreconciledReset = true;
		if (!params.explicitResetReconciliation?.reconciled) {
			reasons.push(
				`short-window remaining increased ${before.remaining5hPct}% -> ${after.remaining5hPct}% without explicit reconciliation`,
			);
		}
	}
	if (
		before.remainingWeeklyPct !== null &&
		after.remainingWeeklyPct !== null &&
		after.remainingWeeklyPct > before.remainingWeeklyPct
	) {
		unreconciledReset = true;
		if (!params.explicitResetReconciliation?.reconciled) {
			reasons.push(
				`weekly remaining increased ${before.remainingWeeklyPct}% -> ${after.remainingWeeklyPct}% without explicit reconciliation`,
			);
		}
	}
	if (
		before.resetsAt5h &&
		after.resetsAt5h &&
		before.resetsAt5h !== after.resetsAt5h &&
		before.remaining5hPct !== null &&
		after.remaining5hPct !== null &&
		after.remaining5hPct >= before.remaining5hPct
	) {
		unreconciledReset = true;
		if (!params.explicitResetReconciliation?.reconciled) {
			reasons.push("short-window reset timestamp changed without reconciled decrease in remaining quota");
		}
	}
	return { reasons: [...new Set(reasons)], unreconciledReset, ambiguous };
}

export function computePodaRemainingAllowance(params: {
	readonly ledger: PodaBudgetLedgerState;
	readonly budget: PodaBudgetShape;
	readonly provider: string;
	readonly taskRunUsage?: Partial<PodaCumulativeBlockUsage>;
	readonly taskRunStartUsage?: Partial<PodaCumulativeBlockUsage>;
}): {
	allowed: boolean;
	reasons: string[];
	blockRemaining: {
		generativeProcesses: number;
		grossTokens: number;
		newTokens: number;
		wallClockMs: number;
		nativeActivityEvents: number;
		additionalUsd: number;
		providerPp: { shortPp: number; weeklyPp: number } | null;
	};
	taskRunRemaining: {
		turns: number;
		generativeProcesses: number;
		grossTokens: number;
		newTokens: number;
		wallClockMs: number;
		nativeActivityEvents: number;
	};
	effectivePerTaskRunCaps: {
		maxProcessesTotal: number;
		maxCumulativeTokensTotal: number;
		maxCumulativeNewTokensTotal: number;
		maxCumulativeStreamStepEvents: number;
		maxCumulativeWallClockMs: number;
	};
} {
	const reasons: string[] = [];
	const u = params.ledger.usage;
	const trUsage = params.taskRunUsage ?? {};
	const b = params.budget.block;
	const t = params.budget.taskRun;
	const sub = (max: number, used: number | undefined): number =>
		Math.max(0, Math.floor(max - (used ?? 0)));
	const blockRemaining = {
		generativeProcesses: sub(b.maxGenerativeProcesses, u.generativeProcesses),
		grossTokens: sub(b.maxGrossTokens, u.grossTokens),
		newTokens: sub(b.maxNewTokens, u.newTokens),
		wallClockMs: sub(b.maxWallClockMs, u.wallClockMs),
		nativeActivityEvents: sub(b.maxNativeActivityEvents, u.nativeActivityEvents),
		additionalUsd: Math.max(0, Math.floor(params.budget.additionalUsd - u.additionalUsd)),
		providerPp: null as { shortPp: number; weeklyPp: number } | null,
	};
	const cap = params.budget.providerCapsPerBlock[params.provider];
	const usedPp = u.providerUsagePp[params.provider] ?? { shortPp: 0, weeklyPp: 0 };
	if (!cap || usedPp.shortPp === null || usedPp.weeklyPp === null) {
		reasons.push(`${params.provider} provider quota usage unknown (fail closed)`);
	} else {
		blockRemaining.providerPp = {
			shortPp: Math.max(0, cap.max5hPp - usedPp.shortPp),
			weeklyPp: Math.max(0, cap.maxWeeklyPp - usedPp.weeklyPp),
		};
	}
	const turnsUsed = Math.max(0, (trUsage.turnsStarted ?? 0) - (params.taskRunStartUsage?.turnsStarted ?? 0));
	const taskRunRemaining = {
		turns: sub(t.maxTurns, turnsUsed),
		generativeProcesses: sub(
			t.maxGenerativeProcesses,
			Math.max(0, (trUsage.generativeProcesses ?? 0) - (params.taskRunStartUsage?.generativeProcesses ?? 0)),
		),
		grossTokens: sub(
			t.maxGrossTokens,
			Math.max(0, (trUsage.grossTokens ?? 0) - (params.taskRunStartUsage?.grossTokens ?? 0)),
		),
		newTokens: sub(
			t.maxNewTokens,
			Math.max(0, (trUsage.newTokens ?? 0) - (params.taskRunStartUsage?.newTokens ?? 0)),
		),
		wallClockMs: sub(
			t.maxWallClockMs,
			Math.max(0, (trUsage.wallClockMs ?? 0) - (params.taskRunStartUsage?.wallClockMs ?? 0)),
		),
		nativeActivityEvents: sub(
			t.maxNativeActivityEvents,
			Math.max(
				0,
				(trUsage.nativeActivityEvents ?? 0) - (params.taskRunStartUsage?.nativeActivityEvents ?? 0),
			),
		),
	};
	const effectivePerTaskRunCaps = {
		maxProcessesTotal: Math.min(taskRunRemaining.generativeProcesses, blockRemaining.generativeProcesses),
		maxCumulativeTokensTotal: Math.min(taskRunRemaining.grossTokens, blockRemaining.grossTokens),
		maxCumulativeNewTokensTotal: Math.min(taskRunRemaining.newTokens, blockRemaining.newTokens),
		maxCumulativeStreamStepEvents: Math.min(
			taskRunRemaining.nativeActivityEvents,
			blockRemaining.nativeActivityEvents,
		),
		maxCumulativeWallClockMs: Math.min(taskRunRemaining.wallClockMs, blockRemaining.wallClockMs),
	};
	if (
		effectivePerTaskRunCaps.maxProcessesTotal <= 0 ||
		effectivePerTaskRunCaps.maxCumulativeTokensTotal <= 0 ||
		effectivePerTaskRunCaps.maxCumulativeNewTokensTotal <= 0 ||
		effectivePerTaskRunCaps.maxCumulativeStreamStepEvents <= 0 ||
		effectivePerTaskRunCaps.maxCumulativeWallClockMs <= 0
	) {
		reasons.push("remaining task-run/block budget exhausted before next turn");
	}
	return {
		allowed: reasons.length === 0,
		reasons: [...new Set(reasons)],
		blockRemaining,
		taskRunRemaining,
		effectivePerTaskRunCaps,
	};
}

export function computePodaConservativeTurnLimits(params: {
	readonly ledger: PodaBudgetLedgerState;
	readonly budget: PodaBudgetShape;
	readonly provider: string;
	readonly taskRunStartUsage: Partial<PodaCumulativeBlockUsage>;
	readonly taskRunUsageSoFar: Partial<PodaCumulativeBlockUsage>;
	readonly deadlineEpochMs?: number | null;
	readonly nowMs?: number;
}): {
	allowed: boolean;
	reasons: string[];
	limits: {
		maxStreamStepEventsPerTurn: number;
		maxTotalTokensPerTurn: number;
		maxNewTokensPerTurn: number;
		maxWallClockMs: number;
		maxObservedMeteredUsd: number;
	};
	effectivePerTaskRunCaps: ReturnType<typeof computePodaRemainingAllowance>["effectivePerTaskRunCaps"];
} {
	const remaining = computePodaRemainingAllowance({
		ledger: params.ledger,
		budget: params.budget,
		provider: params.provider,
		taskRunUsage: params.taskRunUsageSoFar,
		taskRunStartUsage: params.taskRunStartUsage,
	});
	const reasons = [...remaining.reasons];
	let wallClock = Math.min(
		remaining.taskRunRemaining.wallClockMs,
		remaining.blockRemaining.wallClockMs,
	);
	if (typeof params.deadlineEpochMs === "number") {
		const deadlineRemaining = Math.max(0, Math.floor(params.deadlineEpochMs - (params.nowMs ?? Date.now())));
		if (deadlineRemaining <= 0) reasons.push("global block deadline exceeded");
		wallClock = Math.min(wallClock, deadlineRemaining);
	}
	const maxStreamStepEventsPerTurn = remaining.effectivePerTaskRunCaps.maxCumulativeStreamStepEvents;
	const maxTotalTokensPerTurn = remaining.effectivePerTaskRunCaps.maxCumulativeTokensTotal;
	const maxNewTokensPerTurn = remaining.effectivePerTaskRunCaps.maxCumulativeNewTokensTotal;
	if (wallClock <= 0) reasons.push("remaining wall-clock time exhausted");
	const limits = {
		maxStreamStepEventsPerTurn,
		maxTotalTokensPerTurn,
		maxNewTokensPerTurn,
		maxWallClockMs: wallClock,
		maxObservedMeteredUsd: Math.max(0, params.budget.additionalUsd - params.ledger.usage.additionalUsd),
	};
	if (
		limits.maxStreamStepEventsPerTurn <= 0 ||
		limits.maxTotalTokensPerTurn <= 0 ||
		limits.maxNewTokensPerTurn <= 0 ||
		limits.maxWallClockMs <= 0
	) {
		reasons.push("non-positive reactive limit computed; refusing next turn");
	}
	return {
		allowed: reasons.length === 0,
		reasons: [...new Set(reasons)],
		limits,
		effectivePerTaskRunCaps: remaining.effectivePerTaskRunCaps,
	};
}
