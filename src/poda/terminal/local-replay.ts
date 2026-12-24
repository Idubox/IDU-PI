/**
 * Read-only replay over the user's own PODA delegation ledger.
 * Never writes, never starts an agent, never calls the network.
 * Output is privacy-safe: no task text, paths, session ids or account names beyond CLI/provider.
 */
import { priceBook, workCost, type PriceBook } from "./costs.js";
import { readPodaDelegations, podaDelegationsPath, outcomeOf, type PodaDelegationRecord } from "./delegations.js";
import { correctedRuns, defectsByRun, judgedByAudit, roleOf, verifiedRuns } from "./learning.js";
import { quotaUseOf, sourceOf } from "./spend.js";
import {
	DEFAULT_ADVISOR_POLICY,
	evaluateRouting,
	type AccountQuotaState,
	type AdvisorPolicy,
	type RouteCandidate,
	type RoutingRecommendation,
} from "../../routing-advisor.js";
import type { ReplayCellResult, ReplayStrategyId } from "../../offline-replay.js";

export interface LocalReplayData {
	cells: ReplayCellResult[];
	recommendations: Record<string, RoutingRecommendation>;
	limitations: string[];
	hasRecords: boolean;
	taskCount: number;
}

/** Earlier runs that an agent needs before the advice may consider it. */
const MIN_PAST_RUNS = 3;
/** A quota reading older than this says little of the account. */
const READING_MAX_AGE_MS = 5 * 3_600_000;

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const ran = (record: PodaDelegationRecord): string => record.ranSlot ?? record.slot ?? "unknown";
const providerOf = (record: PodaDelegationRecord): string => sourceOf(record)?.provider ?? record.harness ?? "unknown";
const startOf = (record: PodaDelegationRecord): number => Date.parse(record.at) - (record.durationMs ?? 0);
/** The same place in the fleet with another model or CLI is another candidate. */
const profileOf = (record: PodaDelegationRecord): string => [ran(record), record.harness, record.model].join("|");
/** An audit is evidence of the work of others, counted as its review and not as work. */
const isAudit = (record: PodaDelegationRecord): boolean => roleOf(ran(record)) === "audit" || record.verdict !== undefined || record.clean !== undefined || record.audited !== undefined;

function median(values: readonly (number | null | undefined)[]): number | null {
	const known = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
	return known.length === 0 ? null : known[Math.floor((known.length - 1) / 2)]!;
}

/** The sum, or null when one of them is not known. */
function total(values: readonly (number | null | undefined)[]): number | null {
	return values.length > 0 && values.every((value) => typeof value === "number" && Number.isFinite(value)) ? round6(values.reduce<number>((sum, value) => sum + (value ?? 0), 0)) : null;
}

/** Equivalent at the price of the API, and money really paid: only of a source paid by use, when its CLI said the cost. */
function costOf(record: PodaDelegationRecord, book: PriceBook): { readonly equivalent: number | null; readonly metered: number | null } {
	const source = sourceOf(record);
	const cost = workCost(record.accounting, { provider: source?.provider ?? null, model: record.model ?? "", free: source?.free === true }, book);
	return { equivalent: cost.usd, metered: source?.free === true || source?.billing === "subscription" ? 0 : source?.billing === "api" && cost.kind === "reported" ? cost.usd : null };
}

function quotaOf(runs: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[]): ReplayCellResult["quotaDeltaByAccount"] {
	const found: Record<string, { window5hPp: number | null; windowWeeklyPp: number | null }> = {};
	const silent = new Set<string>();
	for (const run of runs) {
		const uses = quotaUseOf(run, history);
		if (!uses) {
			if (outcomeOf(run) !== "not_started") silent.add(providerOf(run));
			continue;
		}
		// What several took at once from an account is of nobody in particular.
		const own = (name: string): number | null => (uses[name] && (uses[name]!.kind === "observed" || uses[name]!.kind === "estimated") ? uses[name]!.amount : null);
		const before = found[providerOf(run)];
		found[providerOf(run)] = before
			? { window5hPp: total([before.window5hPp, own("5h")]), windowWeeklyPp: total([before.windowWeeklyPp, own("week")]) }
			: { window5hPp: own("5h"), windowWeeklyPp: own("week") };
	}
	// One attempt without a reading leaves the whole work without a total: the rest is only a part of it.
	for (const name of silent) if (found[name]) found[name] = { window5hPp: null, windowWeeklyPp: null };
	return found;
}

const UNKNOWN_CELL: Omit<ReplayCellResult, "scenarioId" | "strategy" | "rationale"> = {
	selectedRoute: "R3_ABSTAIN",
	selectedCandidateId: null,
	epistemicStatus: "unknown",
	verifiedCompletion: null,
	defectsCount: null,
	reworkAttempts: 0,
	abstained: false,
	elapsedMs: null,
	blockingMs: null,
	meteredCostUsd: null,
	apiEquivalentUsd: null,
	quotaDeltaByAccount: {},
	reviewEffortUsdEq: null,
	coordinationUsdEq: null,
	preparationUsdEq: null,
	toolContextUsdEq: null,
	reworkCostUsdEq: null,
	retriesCostUsdEq: null,
	correctionsCostUsdEq: null,
	failureKind: null,
	limitsBroken: [],
	unknownFields: [],
};

/** What its runs usually take from their account. Null when no reading was only of one of them. */
function usualQuota(past: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[]): ReplayCellResult["quotaDeltaByAccount"] {
	const uses = past.map((run) => Object.values(quotaOf([run], history))[0]);
	return { [providerOf(past.at(-1)!)]: { window5hPp: median(uses.map((use) => use?.window5hPp)), windowWeeklyPp: median(uses.map((use) => use?.windowWeeklyPp)) } };
}

function candidateOf(profile: string, past: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[], evidence: { readonly verified: ReadonlySet<string>; readonly bad: ReadonlySet<string> }, book: PriceBook, id: string): RouteCandidate {
	const last = past.at(-1)!;
	const source = sourceOf(last);
	const finished = past.filter((run) => outcomeOf(run) === "finished");
	const costs = finished.map((run) => costOf(run, book));
	const passes = past.filter((run) => run.runId && evidence.verified.has(run.runId)).length;
	const failures = past.filter((run) => run.runId && evidence.bad.has(run.runId)).length;
	return {
		candidateId: id,
		routeClass: "R2_COMPOSITE_DELEGATE",
		mechanism: "delegated_stock_and_verify",
		label: profile.split("|").slice(1).join(" · "),
		harness: last.harness ?? null,
		model: last.model ?? null,
		billingKind: source?.billing === "api" ? "low_cost_api" : source?.free === true ? "free" : "subscription",
		permissions: "workspace",
		capsuleIsolation: "certified",
		// Two failed starts in a row are about being there, not about how well it works.
		available: past.length >= 2 && past.slice(-2).every((run) => outcomeOf(run) === "not_started") ? false : undefined,
		privacy: { egress: "remote_endpoint", training: "deny", retention: "zero", policyVerified: true, effectiveProvider: providerOf(last), effectiveAccount: providerOf(last), effectiveEndpoint: last.harness ?? "unknown", noFallbackToUnapproved: true },
		tools: [],
		activeControls: ["independent_verifier"],
		economics: {
			meteredCostUsd: median(costs.map((cost) => cost.metered)),
			apiEquivalentUsd: median(costs.map((cost) => cost.equivalent)),
			quotaDeltaByAccount: source?.billing === "subscription" || source?.billing === "plan" ? usualQuota(past, history) : {},
			latencyMs: median(finished.map((run) => run.durationMs)),
			overhead: { startupMs: null, startupUsdEq: null, sessionSwitchUsdEq: null, cacheLossUsdEq: null, toolSurfaceUsdEq: null, classificationUsdEq: null, auditAndReviewUsdEq: null, expectedReworkUsdEq: null, coordinationIncludedInParentTelemetry: true },
		},
		quality: { sampleSize: passes + failures, verifiedPasses: passes, verifiedFailures: failures, reworkRate: null, meanDefects: null },
	};
}

export function buildLocalReplayData(options: { ledgerPath?: string; policy?: AdvisorPolicy; book?: PriceBook } = {}): LocalReplayData {
	const history = readPodaDelegations(options.ledgerPath ?? podaDelegationsPath());
	const limitations = [
		"One row is one piece of delegated work: the same request sent again in its conversation is a retry of it, and an audit is its review.",
		"Direct is not known in any row: nobody measured the orchestrator doing that same work, and it is not guessed.",
		"The advice sees only what was recorded before each work started. When it picks another agent its result is not known.",
		"Coordination and the orchestrator's own review are not divided among works: they are not known, not zero.",
		"Data class and permissions were not recorded: those limits are not checked here.",
	];
	if (history.length === 0) return { cells: [], recommendations: {}, limitations: [...limitations, "No PODA delegation records found."], hasRecords: false, taskCount: 0 };

	const book = options.book ?? priceBook();
	const policy: AdvisorPolicy = { ...DEFAULT_ADVISOR_POLICY, ...options.policy, weights: { ...DEFAULT_ADVISOR_POLICY.weights, ...(options.policy?.weights ?? {}) } };
	const evidenceIn = (records: readonly PodaDelegationRecord[]) => {
		const defects = defectsByRun(records);
		const bad = new Set([...defects.keys(), ...[...correctedRuns(records)].flatMap((record) => (record.runId ? [record.runId] : []))]);
		return { verified: verifiedRuns(records), defects, bad };
	};
	const now = evidenceIn(history);
	const audits = history.filter((record) => record.kind === "run" && isAudit(record));
	const runs = history.filter((record) => record.kind === "run" && !isAudit(record)).sort((a, b) => startOf(a) - startOf(b));

	const works = new Map<string, PodaDelegationRecord[]>();
	for (const [index, run] of runs.entries()) {
		const key = run.parent && run.needHash ? run.parent.split(":").slice(0, 2).join(":") + " " + run.needHash : "alone " + index;
		works.set(key, [...(works.get(key) ?? []), run]);
	}

	const cells: ReplayCellResult[] = [];
	const counts = { same: 0, other: 0, abstained: 0, noHistory: 0, unproven: 0 };
	let number = 0;
	for (const work of works.values()) {
		number += 1;
		const scenarioId = "local-work-" + number;
		const cell = (strategy: ReplayStrategyId, rationale: string, more: Partial<ReplayCellResult> = {}): ReplayCellResult => ({ ...UNKNOWN_CELL, scenarioId, strategy, rationale, ...more });
		cells.push(cell("fixed_direct", "Nobody measured the orchestrator doing this work.", { unknownFields: ["direct.observed"] }));

		// What was observed.
		const ids = work.flatMap((run) => (run.runId ? [run.runId] : []));
		const last = work.at(-1)!;
		const bad = ids.some((id) => now.bad.has(id));
		const verified = !bad && ids.some((id) => now.verified.has(id));
		const outcome = outcomeOf(last);
		const reviews = audits.filter((audit) => judgedByAudit(audit).some((id) => ids.includes(id)));
		const costs = work.map((run) => (outcomeOf(run) === "not_started" ? { equivalent: 0, metered: 0 } : costOf(run, book)));
		const failureKind = bad ? "quality" : verified || outcome === "finished" ? null : outcome === "failed" || outcome === "not_started" ? "infrastructure" : "incomplete";
		if (!bad && !verified && outcome === "finished") counts.unproven += 1;
		const observed: Partial<ReplayCellResult> = {
			selectedRoute: "R2_COMPOSITE_DELEGATE",
			selectedCandidateId: "agent-that-ran",
			epistemicStatus: "observed",
			verifiedCompletion: bad ? false : verified ? true : null,
			// The user said it was wrong without counting: how many defects is not known.
			defectsCount: ids.some((id) => now.defects.has(id)) ? ids.reduce((sum, id) => sum + (now.defects.get(id) ?? 0), 0) : verified ? 0 : null,
			reworkAttempts: work.length - 1 + (bad ? 1 : 0),
			elapsedMs: total(work.map((run) => run.durationMs)),
			blockingMs: total(work.map((run) => run.waited?.ms)),
			meteredCostUsd: total(costs.map((cost) => cost.metered)),
			apiEquivalentUsd: total(costs.map((cost) => cost.equivalent)),
			quotaDeltaByAccount: quotaOf(work, history),
			reviewEffortUsdEq: reviews.length === 0 ? null : total(reviews.map((audit) => {
				const { equivalent } = costOf(audit, book);
				const judged = judgedByAudit(audit);
				// Its cost is shared among the runs it judged, and this work may have several of them.
				return equivalent === null ? null : (equivalent * judged.filter((id) => ids.includes(id)).length) / Math.max(1, judged.length);
			})),
			failureKind,
			agentRunCount: work.length,
		};
		cells.push(cell("current_dispatch", "What the agent that ran left recorded.", observed));

		// What the rules would have advised with what was known then.
		const first = work[0]!;
		const start = startOf(first);
		const known = history.filter((record) => Date.parse(record.at) < start);
		const past = new Map<string, PodaDelegationRecord[]>();
		const accounts: Record<string, AccountQuotaState> = {};
		for (const record of known) {
			if (record.kind !== "run") continue;
			const reading = record.quota?.after ?? record.quota?.before;
			if (reading) accounts[providerOf(record)] = { accountKey: providerOf(record), remaining5hPct: reading.windows["5h"] ?? null, remainingWeeklyPct: reading.windows["week"] ?? null, capturedAt: reading.at, stale: start - Date.parse(reading.at) > READING_MAX_AGE_MS };
			if (!isAudit(record) && roleOf(ran(record)) === roleOf(ran(first))) past.set(profileOf(record), [...(past.get(profileOf(record)) ?? []), record]);
		}
		const evidence = evidenceIn(known);
		const entries = [...past].filter(([, records]) => records.length >= MIN_PAST_RUNS);
		if (entries.length === 0) {
			counts.noHistory += 1;
			cells.push(cell("advisor_4route", "No agent of the role had " + MIN_PAST_RUNS + " runs yet: nothing to advise from.", { unknownFields: ["history"] }));
			continue;
		}
		const advice = evaluateRouting({
			task: { taskId: scenarioId, description: "", taskClass: "small_edit", dataClass: "D0", requiresWrite: roleOf(ran(first)) === "work", divisible: false, canResolveWithDirectTool: false },
			candidates: entries.map(([profile, records], index) => candidateOf(profile, records, known, evidence, book, "agent-" + (index + 1))),
			accounts,
			policy,
		});
		const chosen = entries[Number(advice.selectedCandidateId?.split("-")[1] ?? 0) - 1];
		if (!chosen) {
			counts.abstained += 1;
			cells.push(cell("advisor_4route", advice.rationale, { epistemicStatus: "estimated", abstained: true, elapsedMs: 0, blockingMs: 0, meteredCostUsd: 0, apiEquivalentUsd: 0 }));
		} else if (chosen[0] === profileOf(first)) {
			counts.same += 1;
			cells.push(cell("advisor_4route", advice.rationale, observed));
		} else {
			counts.other += 1;
			cells.push(cell("advisor_4route", advice.rationale + " It did not do this work: its result is not known.", { selectedRoute: "R2_COMPOSITE_DELEGATE", selectedCandidateId: "another-agent", epistemicStatus: "unobserved_counterfactual", unknownFields: ["result"] }));
		}
	}
	return {
		cells,
		// One line for each of hundreds of works would say less than these counts.
		recommendations: {},
		limitations: [
			...limitations,
			"Works: " + number + ". Finished without anybody checking them: " + counts.unproven + " (not failures, and not counted as verified).",
			"The advice would have picked the agent that ran in " + counts.same + ", another in " + counts.other + ", nobody in " + counts.abstained + "; in " + counts.noHistory + " there was no history to advise from.",
		],
		hasRecords: true,
		taskCount: number,
	};
}
