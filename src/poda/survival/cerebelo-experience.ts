/**
 * PODA survival - what Cerebelo learns from interventions, in shadow.
 *
 * `prediction-circuit.ts` and `supervised-learning.ts` already learn which route
 * a task should take. This ledger answers another question: was it worth
 * migrating, compacting, waiting or intervening at all.
 *
 * A record is written before the outcome and closed once. A summary says how
 * strong its evidence is, and it never turns into a rule by itself: there is no
 * function here that changes a policy.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { scanFileContent } from "../../security-scan.js";
import {
	isP07ProvenanceEligibleForPolicyPromotion,
	type P07ExperienceProvenance,
} from "../p07-policy.js";
import { median } from "./provider-health.js";

export const PODA_EXPERIENCE_TOPICS = Object.freeze([
	"provider_by_hour",
	"model_by_task_class",
	"migration_benefit",
	"cache_waste",
	"premature_compaction",
	"intervention_effect",
	"wait_or_migrate",
	"cheap_model_rework",
	"costly_model_total",
] as const);
export type PodaExperienceTopic = (typeof PODA_EXPERIENCE_TOPICS)[number];

export interface PodaExperienceOpen {
	readonly kind: "decision";
	readonly experienceId: string;
	readonly at: string;
	readonly topic: PodaExperienceTopic;
	/** What made the situation comparable with others: task class, hour, provider. */
	readonly conditions: Readonly<Record<string, string>>;
	readonly decision: string;
	readonly alternatives: readonly string[];
	/** Cost expected per verified unit. Null when there was nothing to base it on. */
	readonly predictedCost: number | null;
	readonly uncertainty: string;
	readonly provenance: P07ExperienceProvenance;
	/** `randomized_pair`: the option was drawn, and the same work ran with the other one. */
	readonly assignment: "observed" | "randomized_pair";
	readonly source: "real" | "simulated";
	readonly shadowOnly: true;
}

export interface PodaExperienceClose {
	readonly kind: "outcome";
	readonly experienceId: string;
	readonly at: string;
	/** New tokens spent, corrections included. */
	readonly cost: number | null;
	readonly verifiedUnits: number;
	readonly corrections: number;
	/** Only an independent check can say it. */
	readonly independentVerdict: "passed" | "failed" | "not_checked";
	readonly evidenceRef: string | null;
}

export type PodaExperienceRecord = (PodaExperienceOpen | PodaExperienceClose) & {
	readonly schemaVersion: 1;
	readonly previousSha256: string;
	readonly sha256: string;
};

const GENESIS = "0".repeat(64);
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function readPodaExperiences(path: string): readonly PodaExperienceRecord[] {
	if (!existsSync(path)) return [];
	let previous = GENESIS;
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line, index) => {
			const { sha256, ...body } = JSON.parse(line) as PodaExperienceRecord;
			if (body.schemaVersion !== 1 || body.previousSha256 !== previous || digest(body) !== sha256) {
				throw new Error(`experience ${index + 1} does not continue the chain`);
			}
			previous = sha256;
			return { ...body, sha256 } as PodaExperienceRecord;
		});
}

/** Only the controller calls this, and it is the only writer of the file. */
export function appendPodaExperience(path: string, entry: PodaExperienceOpen | PodaExperienceClose): PodaExperienceRecord {
	const records = readPodaExperiences(path);
	const own = records.filter((record) => record.experienceId === entry.experienceId);
	if (entry.kind === "decision") {
		if (own.length > 0) throw new Error(`experience ${entry.experienceId} already exists`);
		if (!PODA_EXPERIENCE_TOPICS.includes(entry.topic)) throw new Error(`unknown topic ${entry.topic}`);
		if (entry.alternatives.length === 0) throw new Error("an experience needs at least one alternative");
		if (!entry.uncertainty.trim()) throw new Error("an experience needs its uncertainty");
	} else {
		if (own.length !== 1) throw new Error(`experience ${entry.experienceId} is not open`);
		const figures = [entry.verifiedUnits, entry.corrections, ...(entry.cost === null ? [] : [entry.cost])];
		if (
			!Number.isFinite(Date.parse(entry.at)) ||
			figures.some((value) => !(Number.isFinite(value) && value >= 0)) ||
			!["passed", "failed", "not_checked"].includes(entry.independentVerdict)
		) {
			throw new Error("an outcome needs a valid time, figures and verdict");
		}
		if (Date.parse(entry.at) < Date.parse(own[0]!.at)) throw new Error("an outcome cannot come before its decision");
		if (entry.independentVerdict !== "not_checked" && !entry.evidenceRef?.trim()) throw new Error("a verdict needs its evidence");
	}
	const body = { ...entry, schemaVersion: 1 as const, previousSha256: records.at(-1)?.sha256 ?? GENESIS };
	if (scanFileContent("experience.json", JSON.stringify(body), { includeTests: true }).length > 0) {
		throw new Error("an experience cannot hold secrets");
	}
	const record = { ...body, sha256: digest(body) } as PodaExperienceRecord;
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
	return record;
}

export interface PodaExperienceSummary {
	readonly topic: PodaExperienceTopic;
	readonly conditions: Readonly<Record<string, string>>;
	readonly options: readonly {
		readonly decision: string;
		readonly verifiedExperiences: number;
		readonly passRate: number;
		readonly medianCostPerUnit: number | null;
		readonly medianPredictionErrorPct: number | null;
	}[];
	/**
	 * `descriptive`: what happened. `correlational`: two options differ in comparable
	 * situations, the reason is unknown. `causal`: the option was drawn at random.
	 */
	readonly evidence: "insufficient" | "descriptive" | "correlational" | "causal";
	readonly simulatedOnly: boolean;
	/** At most a proposal for a human and an independent review. */
	readonly proposal: string | null;
	readonly eligibleForReview: boolean;
	readonly operationalAuthority: false;
	readonly limits: readonly string[];
}

export const PODA_MIN_EXPERIENCES_PER_OPTION = 5;

export function summarizePodaExperiences(
	records: readonly PodaExperienceRecord[],
	minPerOption = PODA_MIN_EXPERIENCES_PER_OPTION,
): readonly PodaExperienceSummary[] {
	if (!Number.isInteger(minPerOption) || minPerOption < 2) throw new Error("one experience is never enough");
	const outcomes = new Map(records.flatMap((record) => (record.kind === "outcome" ? [[record.experienceId, record] as const] : [])));
	const groups = new Map<string, { open: PodaExperienceOpen; close: PodaExperienceClose }[]>();
	for (const open of records) {
		if (open.kind !== "decision") continue;
		const close = outcomes.get(open.experienceId);
		if (!close || close.independentVerdict === "not_checked") continue;
		const key = JSON.stringify([open.topic, Object.entries(open.conditions).sort(), open.source]);
		groups.set(key, [...(groups.get(key) ?? []), { open, close }]);
	}
	return [...groups.values()].map((group): PodaExperienceSummary => {
		const options = [...new Set(group.map((entry) => entry.open.decision))].map((decision) => {
			const own = group.filter((entry) => entry.open.decision === decision);
			// A failed mission has no cost per unit, so it lowers the pass rate and not the median.
			const costs = own.flatMap(({ close }) =>
				close.independentVerdict === "passed" && close.cost !== null && close.verifiedUnits > 0 ? [close.cost / close.verifiedUnits] : [],
			);
			const errors = own.flatMap(({ open, close }) =>
				open.predictedCost && close.cost !== null && close.verifiedUnits > 0
					? [Math.abs(close.cost / close.verifiedUnits / open.predictedCost - 1) * 100]
					: [],
			);
			return {
				decision,
				verifiedExperiences: own.length,
				passRate: own.filter((entry) => entry.close.independentVerdict === "passed").length / own.length,
				medianCostPerUnit: median(costs),
				medianPredictionErrorPct: median(errors),
			};
		});
		const comparable = options.filter((option) => option.verifiedExperiences >= minPerOption);
		const pinned = group.every((entry) => isP07ProvenanceEligibleForPolicyPromotion(entry.open.provenance));
		const drawn = group.every((entry) => entry.open.assignment === "randomized_pair");
		const simulatedOnly = group[0]!.open.source === "simulated";
		const evidence =
			comparable.length >= 2 ? (drawn && pinned ? "causal" : "correlational") : comparable.length === 1 ? "descriptive" : "insufficient";
		const ranked = comparable
			.filter((option) => option.medianCostPerUnit !== null)
			.sort((a, b) => b.passRate - a.passRate || a.medianCostPerUnit! - b.medianCostPerUnit!);
		return {
			topic: group[0]!.open.topic,
			conditions: group[0]!.open.conditions,
			options,
			evidence,
			simulatedOnly,
			proposal:
				ranked.length >= 2 ? `review ${ranked[0]!.decision} before ${ranked[1]!.decision} in these conditions` : null,
			eligibleForReview: evidence === "causal" && !simulatedOnly && ranked.length >= 2,
			operationalAuthority: false,
			limits: [
				...(pinned ? [] : ["the service window is not pinned to a revision: a difference has no known cause"]),
				...(drawn ? [] : ["the options were not drawn at random: other differences may explain the result"]),
				...(simulatedOnly ? ["simulated providers: it says nothing about real performance"] : []),
				...(comparable.length < 2 ? [`fewer than ${minPerOption} verified experiences in two options`] : []),
			],
		};
	});
}
