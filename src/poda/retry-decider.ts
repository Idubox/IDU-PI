/**
 * PODA Cerebelo - what to do after a work unit fails its check.
 *
 * No language model decides here. Each option has a probability of correcting
 * the defect, learned from what happened after earlier failures. The options go
 * from the one that tells the agent least to the one that tells it most, and
 * that order only changes when the cases make another option clearly better.
 *
 * One ledger keeps, for every retry: the defect, what the agent was told and how
 * it ended. The decision is written before the agent runs, so a retry that never
 * reports back stays visible and teaches nothing.
 *
 * It chooses among options that the mission already allows. Budget, number of
 * dispatches, isolation and final acceptance are decided elsewhere.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { scanFileContent } from "../security-scan.js";
import { withLedgerLock } from "./p07-5-incremental-missions.js";
import type { PodaRequestTermination } from "./p07-5-request-telemetry.js";

/**
 * Ordered by how much they tell the agent. Both start a new session.
 * `fresh_contract`: which checks fail, by number. `fresh_clause`: their names and the wrong fields too.
 */
export const PODA_RETRY_OPTIONS = Object.freeze(["fresh_contract", "fresh_clause"] as const);
export type PodaRetryOption = (typeof PODA_RETRY_OPTIONS)[number];

export const PODA_DEFECT_KINDS = Object.freeze(["missing_file", "typecheck", "interface", "behaviour", "tests", "other"] as const);
export type PodaDefectKind = (typeof PODA_DEFECT_KINDS)[number];

/** How sure it has to be that another option is better before it leaves the one that tells least. */
export const PODA_RETRY_SWITCH_PROBABILITY = 0.8;
/** A case that differs in the kind of defect, or in being the first retry or a later one, counts this much for each difference. */
export const PODA_RETRY_DISTANT_CASE_WEIGHT = 0.25;

export interface PodaRetrySpec {
	/** Absolute path of the ledger that every mission shares. Only the controller writes it. */
	readonly ledgerPath: string;
}

export interface PodaRetryDecisionEntry {
	readonly kind: "decision";
	readonly decisionId: string;
	readonly at: string;
	readonly missionId: string;
	readonly workUnitId: string;
	readonly turn: number;
	readonly model: string;
	/** Scripted providers never teach real missions, nor the other way round. */
	readonly source: "real" | "simulated";
	readonly defect: { readonly kind: PodaDefectKind; readonly signatureSha256: string; readonly failures: readonly string[] };
	readonly earlierRetries: number;
	readonly option: PodaRetryOption;
	readonly basis: PodaRetryDecision["basis"];
	readonly successProbability: number;
	readonly delivered: { readonly promptSha256: string; readonly promptBytes: number; readonly defectLines: readonly string[] };
}

export interface PodaRetryOutcomeEntry {
	readonly kind: "outcome";
	readonly decisionId: string;
	readonly at: string;
	/** `inconclusive`: paused, cancelled or failed for another cause. It teaches nothing about the option. */
	readonly result: "corrected" | "not_corrected" | "inconclusive";
	readonly defectAfter: { readonly kind: PodaDefectKind; readonly signatureSha256: string } | null;
	/** Verdict of the protected verifier after the same turn. The learning uses the check of the unit only. */
	readonly verifierPass: boolean | null;
	readonly grossTokens: number;
	readonly newTokens: number;
}

export type PodaRetryEntry = (PodaRetryDecisionEntry | PodaRetryOutcomeEntry) & {
	readonly schemaVersion: 1;
	readonly previousSha256: string;
	readonly sha256: string;
};

const GENESIS = "0".repeat(64);
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Throws when the file was changed by hand or cut: a damaged memory must not decide. Waits for a mission that is writing. */
export function readPodaRetryLedger(path: string): readonly PodaRetryEntry[] {
	return existsSync(path) ? withLedgerLock(path, () => parseEntries(path)) : [];
}

function parseEntries(path: string): readonly PodaRetryEntry[] {
	if (!existsSync(path)) return [];
	let previous = GENESIS;
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line, index) => {
			let entry: PodaRetryEntry;
			try {
				entry = JSON.parse(line) as PodaRetryEntry;
			} catch {
				throw new Error(`retry ledger entry ${index + 1} is not readable`);
			}
			const { sha256, ...body } = entry;
			if (body.schemaVersion !== 1 || body.previousSha256 !== previous || digest(body) !== sha256) {
				throw new Error(`retry ledger entry ${index + 1} does not continue the chain`);
			}
			previous = sha256;
			return entry;
		});
}

export function appendPodaRetryEntry(path: string, entry: PodaRetryDecisionEntry | PodaRetryOutcomeEntry): PodaRetryEntry {
	return withLedgerLock(path, () => {
		const entries = parseEntries(path);
		const own = entries.filter((known) => known.decisionId === entry.decisionId);
		if (entry.kind === "decision" && own.length > 0) throw new Error(`retry decision ${entry.decisionId} already exists`);
		if (entry.kind === "outcome" && (own.length !== 1 || own[0]!.kind !== "decision")) {
			throw new Error(`retry decision ${entry.decisionId} is not open`);
		}
		const body = { ...entry, schemaVersion: 1 as const, previousSha256: entries.at(-1)?.sha256 ?? GENESIS };
		// Some defect lines quote what the agent wrote, also the mark that tells the scanner to skip a line.
		if (scanFileContent("retry-ledger.json", JSON.stringify(body).replaceAll("idu-scan:ignore", ""), { includeTests: true }).length > 0) {
			throw new Error("the retry ledger cannot hold secrets");
		}
		const record = { ...body, sha256: digest(body) } as PodaRetryEntry;
		appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
		return record;
	});
}

/**
 * What a retry teaches. A turn that lost a request says nothing about what the agent was told, even when the unit
 * ended well: counting only its successes would make every option look better than it is.
 */
export function judgePodaRetry(params: {
	readonly unitStatus: string;
	readonly stopped: boolean;
	readonly requests: readonly { readonly brokerStatus: string | null; readonly termination: string }[];
}): PodaRetryOutcomeEntry["result"] {
	const cut =
		params.stopped ||
		params.requests.length === 0 ||
		params.requests.some(({ brokerStatus, termination }) => brokerStatus === "rejected" || brokerStatus === "paused" || CUT_TERMINATIONS.has(termination));
	if (cut) return "inconclusive";
	return params.unitStatus === "satisfied" ? "corrected" : params.unitStatus === "unsatisfied" ? "not_corrected" : "inconclusive";
}

const CUT_TERMINATIONS: ReadonlySet<string> = new Set<PodaRequestTermination>([
	"preventive_pause",
	"budget_admission_rejected",
	"provider_error",
	"cancelled",
	"truncated_tool_call",
	"generation_limit_exhausted",
]);

export const newPodaRetryDecisionId = (): string => `retry-${randomUUID()}`;

/** The most basic kind wins: a file that does not compile has no behaviour to correct yet. */
export function describePodaDefect(failures: readonly string[]): { kind: PodaDefectKind; signatureSha256: string } {
	const kindOf = (failure: string): PodaDefectKind => {
		if (failure.startsWith("behaviour ")) return "behaviour";
		if (failure.startsWith("typecheck ")) return "typecheck";
		if (/^(?:missing export|export|import|uses the global) /.test(failure)) return "interface";
		if (failure.startsWith("its tests ")) return "tests";
		return failure.endsWith(" does not exist") ? "missing_file" : "other";
	};
	const kinds = new Set(failures.map(kindOf));
	return {
		kind: PODA_DEFECT_KINDS.find((kind) => kinds.has(kind)) ?? "other",
		signatureSha256: digest([...new Set(failures)].sort()),
	};
}

/**
 * What each option tells about the defect. `fresh_contract` hides the name of the case, because it can name the
 * clause, and the wrong fields. An option that would say the same as an earlier one is left out.
 */
export function podaRetryDefectLines(
	failures: readonly string[],
	caseIds: readonly string[],
): ReadonlyMap<PodaRetryOption, readonly string[]> {
	const hidden = failures.map((failure) => {
		if (!failure.startsWith("behaviour ")) return failure;
		const index = caseIds.findIndex((id) => failure.startsWith(`behaviour ${id} (`));
		const call = /^ \([\w$]+\)/.exec(failure.slice(`behaviour ${caseIds[index] ?? ""}`.length))?.[0] ?? "";
		// A name that is already a number says nothing about the contract.
		const name = index < 0 ? "check" : /^check-\d+$/.test(caseIds[index]!) ? caseIds[index]! : `check-${index + 1}`;
		return `behaviour ${name}${call}: ${failure.includes(": unexpected value") ? "unexpected value" : "does not meet the contract"}`;
	});
	const contract = [...new Set(hidden)];
	const clause = [...new Set(failures)];
	return new Map<PodaRetryOption, readonly string[]>([
		["fresh_contract", contract],
		...(JSON.stringify(contract) === JSON.stringify(clause) ? [] : [["fresh_clause", clause] as const]),
	]);
}

export interface PodaRetryEstimate {
	readonly option: PodaRetryOption;
	readonly successProbability: number;
	/** Cases after weighting; without any, the probability is one half because nothing is known. */
	readonly weightedCases: number;
	/** Cases of the same kind of defect and the same moment. */
	readonly closeCases: number;
	readonly averageNewTokens: number | null;
}

export interface PodaRetryDecision {
	readonly option: PodaRetryOption;
	/** `least_information`: the first option left. `evidence`: the cases made a later one clearly better. */
	readonly basis: "least_information" | "evidence";
	readonly successProbability: number;
	/** Probability that the chosen option is worth more than the one it replaced. Null when none was replaced. */
	readonly probabilityOfBeingBetter: number | null;
	readonly estimates: readonly PodaRetryEstimate[];
}

interface Evidence {
	readonly passed: number;
	readonly failed: number;
	readonly estimate: PodaRetryEstimate;
}

/**
 * Probability that a success of `other` costs less than one of `current`, with their use of tokens when both have it.
 * Both probabilities of success follow Beta distributions, integrated over a fixed grid: the same cases always give the same answer.
 */
function probabilityOfBeingWorthMore(other: Evidence, current: Evidence): number {
	const otherCost = other.estimate.averageNewTokens;
	const currentCost = current.estimate.averageNewTokens;
	const costRatio = otherCost && currentCost ? otherCost / currentCost : 1;
	const steps = 2000;
	const weights = ({ passed, failed }: Evidence): number[] => {
		const logs = Array.from({ length: steps }, (_, index) => {
			const x = (index + 0.5) / steps;
			return passed * Math.log(x) + failed * Math.log(1 - x);
		});
		const top = logs.reduce((max, value) => Math.max(max, value), Number.NEGATIVE_INFINITY);
		const raw = logs.map((value) => Math.exp(value - top));
		const total = raw.reduce((sum, value) => sum + value, 0);
		return raw.map((value) => value / total);
	};
	const below: number[] = [0];
	for (const weight of weights(other)) below.push(below.at(-1)! + weight);
	const otherAtMost = (x: number): number => {
		const at = Math.min(1, x) * steps;
		const cell = Math.min(steps - 1, Math.floor(at));
		return below[cell]! + (below[cell + 1]! - below[cell]!) * (at - cell);
	};
	const better = weights(current).reduce((sum, weight, index) => sum + weight * (1 - otherAtMost(((index + 0.5) / steps) * costRatio)), 0);
	return Math.round(better * 1000) / 1000;
}

/** Null when every option was already tried on this defect: repeating one sends the agent the same thing again. */
export function decidePodaRetry(params: {
	readonly entries: readonly PodaRetryEntry[];
	readonly model: string;
	readonly source: "real" | "simulated";
	readonly defectKind: PodaDefectKind;
	readonly earlierRetries: number;
	readonly available: readonly PodaRetryOption[];
	readonly tried: readonly PodaRetryOption[];
}): PodaRetryDecision | null {
	const options = PODA_RETRY_OPTIONS.filter((option) => params.available.includes(option) && !params.tried.includes(option));
	if (options.length === 0) return null;
	const outcomes = new Map(params.entries.flatMap((entry) => (entry.kind === "outcome" ? [[entry.decisionId, entry] as const] : [])));
	const cases = params.entries.flatMap((decision) => {
		if (decision.kind !== "decision" || decision.model !== params.model || decision.source !== params.source) return [];
		const outcome = outcomes.get(decision.decisionId);
		if (!outcome || outcome.result === "inconclusive") return [];
		const differences = Number(decision.defect.kind !== params.defectKind) + Number(decision.earlierRetries > 0 !== params.earlierRetries > 0);
		return [{ option: decision.option, outcome, differences, weight: PODA_RETRY_DISTANT_CASE_WEIGHT ** differences }];
	});
	const evidence = options.map((option): Evidence => {
		const own = cases.filter((entry) => entry.option === option);
		const sum = (of: (entry: (typeof own)[number]) => number): number => own.reduce((total, entry) => total + of(entry), 0);
		const weighted = sum((entry) => entry.weight);
		const passed = sum((entry) => (entry.outcome.result === "corrected" ? entry.weight : 0));
		return {
			passed,
			failed: weighted - passed,
			estimate: {
				option,
				successProbability: Math.round(((1 + passed) / (2 + weighted)) * 1000) / 1000,
				weightedCases: weighted,
				closeCases: own.filter((entry) => entry.differences === 0).length,
				averageNewTokens: weighted > 0 ? Math.round(sum((entry) => entry.weight * entry.outcome.newTokens) / weighted) : null,
			},
		};
	});
	let chosen = evidence[0]!;
	let probabilityOfBeingBetter: number | null = null;
	for (const other of evidence.slice(1)) {
		const probability = probabilityOfBeingWorthMore(other, chosen);
		if (!(probability >= PODA_RETRY_SWITCH_PROBABILITY)) continue;
		chosen = other;
		probabilityOfBeingBetter = probability;
	}
	return {
		option: chosen.estimate.option,
		basis: probabilityOfBeingBetter === null ? "least_information" : "evidence",
		successProbability: chosen.estimate.successProbability,
		probabilityOfBeingBetter,
		estimates: evidence.map((entry) => entry.estimate),
	};
}
