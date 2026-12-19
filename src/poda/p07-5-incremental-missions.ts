/**
 * PODA P07.5 - a project built through several small missions.
 *
 * - The plan groups pending work units into missions. Two units per mission is
 *   only the starting size; units already done are left out and the operator can
 *   give any grouping that keeps the order.
 * - The ledger adds up what every mission of the project spent, failed ones
 *   included. It is append-only and hash-chained, so a new mission can neither
 *   start from zero nor hide an earlier one.
 * - The checkpoint carries unapproved work from one mission to the next.
 *
 * Nothing here launches a mission or grants an authorization.
 */
import { createHash } from "node:crypto";
import {
	appendFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { scanFileContent } from "../security-scan.js";
import type { PodaV01MissionResult } from "./p07-5-mission-runtime.js";

// --- Plan ------------------------------------------------------------------

export interface PodaPlannedMission {
	readonly sequence: number;
	readonly workUnitIds: readonly string[];
	readonly throughWorkUnitId: string;
	/** Only the closing mission runs the final protected acceptance. */
	readonly closing: boolean;
}

export function planPodaIncrementalMissions(params: {
	readonly units: readonly { readonly workUnitId: string; readonly satisfied: boolean }[];
	readonly unitsPerMission?: number;
	/** Explicit grouping of the pending units, in order. */
	readonly groups?: readonly (readonly string[])[];
}): { readonly alreadySatisfied: readonly string[]; readonly missions: readonly PodaPlannedMission[] } {
	const pending = params.units.filter((unit) => !unit.satisfied).map((unit) => unit.workUnitId);
	const size = params.unitsPerMission ?? 2;
	if (!Number.isInteger(size) || size < 1) throw new Error("unitsPerMission must be a positive integer");
	const groups =
		params.groups ??
		Array.from({ length: Math.ceil(pending.length / size) }, (_, index) =>
			pending.slice(index * size, (index + 1) * size),
		);
	if (groups.some((group) => group.length === 0) || groups.flat().join("\n") !== pending.join("\n")) {
		throw new Error(`groups must contain every pending unit once and in order: ${pending.join(", ")}`);
	}
	return {
		alreadySatisfied: params.units.filter((unit) => unit.satisfied).map((unit) => unit.workUnitId),
		missions: groups.map((workUnitIds, index) => ({
			sequence: index + 1,
			workUnitIds,
			throughWorkUnitId: workUnitIds.at(-1)!,
			closing: index === groups.length - 1,
		})),
	};
}

// --- Cumulative ledger -------------------------------------------------------

export interface PodaProjectUsage {
	readonly grossTokens: number;
	readonly newTokens: number;
	readonly turns: number;
	readonly generativeProcesses: number;
	readonly preventivePauses: number;
	readonly verifications: number;
	/** New input tokens of the first answered request of every later fresh session. */
	readonly contextReconstructionTokens: number;
}

export interface PodaProjectCaps {
	readonly maxGrossTokens: number;
	readonly maxNewTokens: number;
}

/** Links a mission to its project. The live authorization covers it with the rest of the spec. */
export interface PodaProjectLink {
	readonly projectId: string;
	readonly ledgerPath: string;
	/** Last entry the operator saw. A ledger that was replaced, cut or moved on does not match. */
	readonly expectedHeadSha256: string;
	readonly caps: PodaProjectCaps;
	/** Required to raise the caps the project already works with. */
	readonly capsRaiseAuthorizationReference?: string | null;
	/** Manifest of the checkpoint the workspace was prepared from. */
	readonly checkpointManifestSha256?: string | null;
	/** Required after a mission that did not finish. */
	readonly replan?: PodaProjectReplan | null;
}

/** Why the next mission is expected to go differently, written before asking for its authorization. */
export interface PodaProjectReplan {
	/** Ledger entry that opened the unfinished mission. */
	readonly afterMissionSha256: string;
	/** Its mission-result.json, or its journal.jsonl when it crashed without one. Admission reads it again. */
	readonly evidencePath: string;
	readonly evidenceSha256: string;
	/** checkpoint.json saved from that mission. Null only when it left no result. */
	readonly checkpointPath: string | null;
	readonly diagnosis: PodaReplanDiagnosis;
	/** Ties all of the above to the mission and the budget it was written for. */
	readonly planSha256: string;
}

export interface PodaReplanDiagnosis {
	/** What the evidence itself says. Admission compares it with the file. */
	readonly observed: readonly string[];
	/** Written by a person: no check here can tell whether it is right. */
	readonly cause: string;
	readonly change: string;
}

type PodaProjectEntryBody =
	| {
			/** A mission that ran before the ledger existed. */
			readonly kind: "imported";
			readonly missionId: string;
			readonly authorizationReference: string;
			readonly status: string;
			readonly usage: PodaProjectUsage;
			/** Where the figures come from. */
			readonly source: string;
	  }
	| {
			readonly kind: "opened";
			readonly missionId: string;
			readonly authorizationReference: string;
			readonly budget: { readonly maxGrossTokens: number; readonly maxNewTokens: number };
			readonly caps: PodaProjectCaps;
			readonly capsRaiseAuthorizationReference: string | null;
			readonly checkpointManifestSha256: string | null;
			readonly replan: PodaProjectReplan | null;
	  }
	| {
			readonly kind: "closed";
			readonly missionId: string;
			readonly openedSha256: string;
			readonly status: string;
			readonly usage: PodaProjectUsage;
	  }
	| {
			/** The mission ended without confirming its final use. It stays open; `usage` is what was measured so far. */
			readonly kind: "unconfirmed";
			readonly missionId: string;
			readonly openedSha256: string;
			readonly status: string;
			readonly usage: PodaProjectUsage;
	  };

export type PodaProjectLedgerEntry = PodaProjectEntryBody & {
	readonly schemaVersion: 1;
	readonly seq: number;
	readonly projectId: string;
	readonly at: string;
	readonly previousSha256: string;
	readonly sha256: string;
};

const GENESIS = "0".repeat(64);
const USAGE_KEYS = [
	"grossTokens",
	"newTokens",
	"turns",
	"generativeProcesses",
	"preventivePauses",
	"verifications",
	"contextReconstructionTokens",
] as const;
const NO_USAGE = Object.fromEntries(USAGE_KEYS.map((key) => [key, 0])) as unknown as PodaProjectUsage;

const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

function addUsage(a: PodaProjectUsage, b: PodaProjectUsage): PodaProjectUsage {
	return Object.fromEntries(USAGE_KEYS.map((key) => [key, a[key] + b[key]])) as unknown as PodaProjectUsage;
}

function assertUsage(usage: PodaProjectUsage): void {
	for (const key of USAGE_KEYS) {
		if (!Number.isSafeInteger(usage[key]) || usage[key] < 0) {
			throw new Error(`project usage ${key} must be a non-negative integer`);
		}
	}
}

/** Reads and checks the whole chain. Throws on any change to an earlier entry. */
export function readPodaProjectLedger(path: string, projectId: string): readonly PodaProjectLedgerEntry[] {
	if (!existsSync(path)) throw new Error(`project ledger not found: ${path}`);
	const entries: PodaProjectLedgerEntry[] = [];
	let previous = GENESIS;
	for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
		const seq = entries.length + 1;
		let entry: PodaProjectLedgerEntry;
		try {
			entry = JSON.parse(line) as PodaProjectLedgerEntry;
		} catch {
			throw new Error(`project ledger entry ${seq} is not valid JSON`);
		}
		const { sha256: recorded, ...body } = entry;
		if (
			entry.schemaVersion !== 1 ||
			entry.seq !== seq ||
			entry.projectId !== projectId ||
			entry.previousSha256 !== previous ||
			recorded !== sha256(JSON.stringify(body))
		) {
			throw new Error(`project ledger entry ${seq} does not continue the chain of ${projectId}`);
		}
		if (entry.kind !== "opened") assertUsage(entry.usage);
		entries.push(entry);
		previous = recorded;
	}
	if (entries.length === 0) throw new Error(`project ledger is empty: ${path}`);
	return entries;
}

function append(path: string, projectId: string, body: PodaProjectEntryBody, at: string): PodaProjectLedgerEntry {
	const entries = existsSync(path) ? readPodaProjectLedger(path, projectId) : [];
	const payload = {
		...body,
		schemaVersion: 1 as const,
		seq: entries.length + 1,
		projectId,
		at,
		previousSha256: entries.at(-1)?.sha256 ?? GENESIS,
	};
	const entry = { ...payload, sha256: sha256(JSON.stringify(payload)) };
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
	return entry;
}

export function withLedgerLock<T>(path: string, action: () => T): T {
	const lock = `${path}.lock`;
	mkdirSync(dirname(path), { recursive: true });
	for (let attempt = 0; ; attempt += 1) {
		try {
			mkdirSync(lock);
			break;
		} catch {
			if (attempt >= 50) throw new Error(`project ledger is locked: ${lock}`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
	try {
		return action();
	} finally {
		rmdirSync(lock);
	}
}

/** Starts a ledger with what the project already spent. It never replaces one. */
export function createPodaProjectLedger(params: {
	readonly path: string;
	readonly projectId: string;
	readonly at: string;
	readonly history: readonly Omit<Extract<PodaProjectEntryBody, { kind: "imported" }>, "kind">[];
}): readonly PodaProjectLedgerEntry[] {
	if (params.history.length === 0) throw new Error("a project ledger starts with its earlier missions");
	params.history.forEach((mission) => assertUsage(mission.usage));
	return withLedgerLock(params.path, () => {
		if (existsSync(params.path)) throw new Error(`project ledger already exists: ${params.path}`);
		return params.history.map((mission) =>
			append(params.path, params.projectId, { ...mission, kind: "imported" }, params.at),
		);
	});
}

/** The latest mission of the ledger. Imported ones ran before this rule existed. */
function lastMissionOf(entries: readonly PodaProjectLedgerEntry[]) {
	const opened = entries.flatMap((entry) => (entry.kind === "opened" ? [entry] : [])).at(-1);
	if (!opened) return null;
	const closed = entries.find((entry) => entry.kind === "closed" && entry.openedSha256 === opened.sha256);
	return {
		missionId: opened.missionId,
		openedSha256: opened.sha256,
		status: closed?.kind === "closed" ? closed.status : "unclosed",
		checkpointManifestSha256: opened.checkpointManifestSha256,
	};
}

export function summarizePodaProjectLedger(entries: readonly PodaProjectLedgerEntry[]) {
	const closed = new Set(entries.flatMap((entry) => (entry.kind === "closed" ? [entry.openedSha256] : [])));
	const unclosed = entries.flatMap((entry) =>
		entry.kind === "opened" && !closed.has(entry.sha256) ? [entry] : [],
	);
	const spent = entries.reduce(
		(sum, entry) => (entry.kind === "imported" || entry.kind === "closed" ? addUsage(sum, entry.usage) : sum),
		NO_USAGE,
	);
	const held = unclosed.map((opened) => {
		const notes = entries.flatMap((entry) => (entry.kind === "unconfirmed" && entry.openedSha256 === opened.sha256 ? [entry.usage] : []));
		const measured = {
			grossTokens: Math.max(0, ...notes.map((usage) => usage.grossTokens)),
			newTokens: Math.max(0, ...notes.map((usage) => usage.newTokens)),
		};
		return { measured, imputed: podaImputedBudget(opened.budget, measured) };
	});
	const total = (of: "measured" | "imputed"): PodaProjectAmount => ({
		grossTokens: held.reduce((sum, mission) => sum + mission[of].grossTokens, 0),
		newTokens: held.reduce((sum, mission) => sum + mission[of].newTokens, 0),
	});
	const measured = total("measured");
	const imputed = total("imputed");
	return {
		headSha256: entries.at(-1)?.sha256 ?? GENESIS,
		missions: entries.filter((entry) => entry.kind === "imported" || entry.kind === "opened").length,
		spent,
		/** Of the missions that never closed: what was measured, and the rest of their budget, charged without being measured. */
		unconfirmed: { measured, imputed },
		/** A mission that never closed counts with its whole budget, or with what was measured when that is more. */
		committed: {
			grossTokens: spent.grossTokens + measured.grossTokens + imputed.grossTokens,
			newTokens: spent.newTokens + measured.newTokens + imputed.newTokens,
		},
		unclosedMissions: unclosed.map((entry) => entry.missionId),
		lastMission: lastMissionOf(entries),
		caps: entries.reduce<PodaProjectCaps | null>(
			(caps, entry) => (entry.kind === "opened" ? entry.caps : caps),
			null,
		),
	};
}

/** What this mission adds to its project, whatever its result was. */
export interface PodaProjectCapacity {
	readonly remaining: PodaProjectAmount;
	/** What stays after the next mission spends its whole budget. */
	readonly remainingAfterNext: PodaProjectAmount;
	/** Future missions at the same budget as the next one. */
	readonly neededByFuture: PodaProjectAmount;
	readonly shortfall: PodaProjectAmount;
	readonly coversPlan: boolean;
	/** Ways to fit the plan. None is applied: the operator chooses one when a mission is prepared. */
	readonly alternatives: readonly {
		readonly id: "same_for_all" | "smaller_future_missions" | "one_future_mission_less" | "raise_the_ceiling";
		readonly perFutureMission: PodaProjectAmount;
		readonly nextMission: PodaProjectAmount;
		readonly futureMissions: number;
		readonly needsNewCeilingAuthorization: boolean;
	}[];
}

interface PodaProjectAmount {
	readonly grossTokens: number;
	readonly newTokens: number;
}

/** What is left of a mission's budget after what was measured: the part charged when its final use is not confirmed. */
export const podaImputedBudget = (
	budget: { readonly maxGrossTokens: number; readonly maxNewTokens: number },
	measured: PodaProjectAmount,
): PodaProjectAmount => ({
	grossTokens: Math.max(0, budget.maxGrossTokens - measured.grossTokens),
	newTokens: Math.max(0, budget.maxNewTokens - measured.newTokens),
});

/**
 * Reserves the planned work explicitly. The admission only looks at the next
 * mission, so a failed attempt can leave the last ones without budget unnoticed.
 */
export function evaluatePodaProjectCapacity(params: {
	readonly committed: PodaProjectAmount;
	readonly caps: PodaProjectCaps;
	readonly nextBudget: { readonly maxGrossTokens: number; readonly maxNewTokens: number };
	readonly futureMissions: number;
}): PodaProjectCapacity {
	const { futureMissions: future } = params;
	const amount = (of: (key: keyof PodaProjectAmount) => number): PodaProjectAmount => ({
		grossTokens: of("grossTokens"),
		newTokens: of("newTokens"),
	});
	const next = { grossTokens: params.nextBudget.maxGrossTokens, newTokens: params.nextBudget.maxNewTokens };
	const caps = { grossTokens: params.caps.maxGrossTokens, newTokens: params.caps.maxNewTokens };
	const remaining = amount((key) => caps[key] - params.committed[key]);
	const remainingAfterNext = amount((key) => remaining[key] - next[key]);
	const neededByFuture = amount((key) => next[key] * future);
	const shortfall = amount((key) => Math.max(0, neededByFuture[key] - remainingAfterNext[key]));
	const coversPlan = shortfall.grossTokens === 0 && shortfall.newTokens === 0;
	const share = (total: PodaProjectAmount, missions: number): PodaProjectAmount =>
		amount((key) => Math.max(0, Math.min(next[key], Math.floor(total[key] / missions))));
	const each = share(remaining, future + 1);
	return {
		remaining,
		remainingAfterNext,
		neededByFuture,
		shortfall,
		coversPlan,
		alternatives:
			coversPlan || future === 0
				? []
				: [
						{ id: "smaller_future_missions", nextMission: next, perFutureMission: share(remainingAfterNext, future), futureMissions: future, needsNewCeilingAuthorization: false },
						{ id: "same_for_all", nextMission: each, perFutureMission: each, futureMissions: future, needsNewCeilingAuthorization: false },
						...(future > 1
							? [{ id: "one_future_mission_less" as const, nextMission: next, perFutureMission: share(remainingAfterNext, future - 1), futureMissions: future - 1, needsNewCeilingAuthorization: false }]
							: []),
						{ id: "raise_the_ceiling", nextMission: next, perFutureMission: next, futureMissions: future, needsNewCeilingAuthorization: true },
					],
	};
}

export function podaProjectUsageOf(result: PodaV01MissionResult): PodaProjectUsage {
	const { usage } = result.ledger;
	let previousSession = result.turns[0]?.nativeSessionId ?? null;
	let contextReconstructionTokens = 0;
	for (const turn of result.turns.slice(1)) {
		if (turn.nativeSessionId !== previousSession) {
			const first = turn.requestTelemetry?.find((record) => record.usage.input !== null);
			contextReconstructionTokens += (first?.usage.input ?? 0) + (first?.usage.cacheWrite ?? 0);
		}
		previousSession = turn.nativeSessionId;
	}
	return {
		grossTokens: usage.grossTokens,
		newTokens: usage.newTokens,
		turns: usage.turnsStarted,
		generativeProcesses: usage.generativeProcesses,
		preventivePauses: result.preventivePause?.pauses.length ?? 0,
		verifications:
			(result.supervisedCycle?.attempts.filter((attempt) => attempt.verificationExecuted).length ?? 0) +
			(result.verification && result.turns.length === 0 ? 1 : 0) +
			(result.workUnitCheckRuns ?? 0),
		contextReconstructionTokens,
	};
}

type OpenedEntry = Extract<PodaProjectLedgerEntry, { kind: "opened" }>;

/** What the evidence of an unfinished mission says. Throws when it belongs to something else. */
function readUnfinishedEvidence(path: string, entries: readonly PodaProjectLedgerEntry[], opened: OpenedEntry) {
	let content: Buffer;
	try {
		content = readFileSync(path);
	} catch {
		throw new Error(`evidence ${path} cannot be read`);
	}
	const text = content.toString("utf8");
	const belongs = (missionId: unknown, authorizationReference: unknown): void => {
		if (missionId !== opened.missionId) throw new Error(`evidence ${path} is of mission ${String(missionId)} and not of ${opened.missionId}`);
		if (authorizationReference !== opened.authorizationReference) throw new Error(`evidence ${path} is of another authorization`);
	};
	const closed = entries.find((entry) => entry.kind === "closed" && entry.openedSha256 === opened.sha256);
	// A mission whose final use was never confirmed stays open, and it may still have its result.
	const hasResult = closed !== undefined || basename(path) !== "journal.jsonl";
	let observed: string[];
	try {
		if (hasResult) {
			const result = JSON.parse(text);
			belongs(result.missionId, result.authorization?.authorizationReference);
			if (closed?.kind === "closed") {
				if (result.status !== closed.status) {
					throw new Error(`evidence ${path} says ${String(result.status)} and the ledger says ${closed.status}`);
				}
				if (canonicalText(podaProjectUsageOf(result)) !== canonicalText(closed.usage)) {
					throw new Error(`evidence ${path} has another consumption than the ledger`);
				}
			}
			observed = [`status: ${String(result.status)}`, ...(result.reasons ?? []).map(String)];
		} else {
			// A crash can cut the last line. Any other damage is not accepted.
			const lines = text.split("\n").filter((line) => line.trim());
			const events = lines.flatMap((line, index) => {
				try {
					return [JSON.parse(line)];
				} catch (err) {
					if (index === lines.length - 1 && index > 0) return [];
					throw err;
				}
			});
			const started = events[0];
			if (started?.type !== "mission_started") throw new Error(`evidence ${path} does not begin with mission_started`);
			for (const event of events) belongs(event.missionId, started.data?.authorizationReference);
			if (events.some((event) => event.type === "mission_finished")) {
				throw new Error(`evidence ${path} says that the mission finished: use its mission-result.json`);
			}
			observed = [`last event: ${String(events.at(-1).type)}`];
		}
	} catch (err) {
		if (err instanceof SyntaxError) throw new Error(`evidence ${path} is not valid JSON`);
		if (err instanceof TypeError) throw new Error(`evidence ${path} does not have the expected fields`);
		throw err;
	}
	return { sha256: sha256(content), observed, hasResult };
}

/** The checkpoint must be the one of the mission to admit, and come from that same evidence. */
function assertOwnCheckpoint(path: string | null, manifestSha256: string | null, evidenceSha256: string, opened: OpenedEntry): void {
	let text: string;
	try {
		text = readFileSync(path ?? "", "utf8");
	} catch {
		throw new Error(`checkpoint ${path ?? "of the unfinished mission"} cannot be read`);
	}
	if (sha256(text) !== manifestSha256) throw new Error(`checkpoint ${path} is not the one of this mission`);
	const { source } = JSON.parse(text) as Partial<PodaProjectCheckpoint>;
	if (
		source?.missionId !== opened.missionId ||
		source.authorizationReference !== opened.authorizationReference ||
		source.evidence !== podaCheckpointEvidence(evidenceSha256)
	) {
		throw new Error(`checkpoint ${path} does not come from the evidence of ${opened.missionId}`);
	}
}

/** How a checkpoint names the result it was saved from. */
export const podaCheckpointEvidence = (resultSha256: string): string => `mission-result.json sha256 ${resultSha256}`;

type MissionBudget = { readonly maxGrossTokens: number; readonly maxNewTokens: number };

/** The same text for the same values, whatever the order of the fields. */
function canonicalText(value: unknown): string {
	return JSON.stringify(value, (_key, entry: unknown) =>
		entry && typeof entry === "object" && !Array.isArray(entry)
			? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
			: entry,
	);
}

function planSha256Of(replan: Omit<PodaProjectReplan, "planSha256">, missionId: string, budget: MissionBudget, manifestSha256: string | null): string {
	const { afterMissionSha256, evidenceSha256, diagnosis } = replan;
	return sha256(
		canonicalText([
			missionId, budget, manifestSha256,
			afterMissionSha256, evidenceSha256, diagnosis.observed, diagnosis.cause, diagnosis.change,
		]),
	);
}

const unfinishedMissionOf = (entries: readonly PodaProjectLedgerEntry[]): OpenedEntry | null =>
	entries.flatMap((entry) => (entry.kind === "opened" ? [entry] : [])).at(-1) ?? null;

/** Builds the new plan from the files of the unfinished mission. Throws when they are not its own. */
export function podaReplanFor(params: {
	readonly entries: readonly PodaProjectLedgerEntry[];
	readonly evidencePath: string;
	readonly checkpointPath: string | null;
	readonly checkpointManifestSha256: string | null;
	readonly missionId: string;
	readonly budget: MissionBudget;
	readonly diagnosis: { readonly cause: string; readonly change: string };
}): PodaProjectReplan {
	const opened = unfinishedMissionOf(params.entries);
	if (!opened) throw new Error("no mission of the ledger needs a new plan");
	const evidence = readUnfinishedEvidence(params.evidencePath, params.entries, opened);
	const replan = {
		afterMissionSha256: opened.sha256,
		evidencePath: params.evidencePath,
		evidenceSha256: evidence.sha256,
		checkpointPath: evidence.hasResult ? params.checkpointPath : null,
		diagnosis: { observed: evidence.observed, cause: params.diagnosis.cause, change: params.diagnosis.change },
	};
	return { ...replan, planSha256: planSha256Of(replan, params.missionId, params.budget, params.checkpointManifestSha256) };
}

/** Why the new plan does not correspond to the unfinished mission. Null means that it does. */
function replanProblem(params: {
	readonly replan: PodaProjectReplan;
	readonly entries: readonly PodaProjectLedgerEntry[];
	readonly checkpointManifestSha256: string | null;
	readonly missionId: string;
	readonly budget: MissionBudget;
}): string | null {
	const { replan, entries } = params;
	const opened = unfinishedMissionOf(entries)!;
	const { diagnosis } = replan;
	if (replan.afterMissionSha256 !== opened.sha256) return "the new plan is for another mission of the ledger";
	const written = (text: unknown): boolean => typeof text === "string" && text.trim() !== "";
	if (!written(diagnosis?.cause) || !written(diagnosis.change)) return "the diagnosis needs a cause and a change";
	try {
		const evidence = readUnfinishedEvidence(replan.evidencePath, entries, opened);
		if (evidence.sha256 !== replan.evidenceSha256) return `evidence ${replan.evidencePath} does not have the hash of the new plan`;
		if (JSON.stringify(diagnosis.observed) !== JSON.stringify(evidence.observed)) return "the diagnosis does not match the reasons of the evidence";
		if (evidence.hasResult) assertOwnCheckpoint(replan.checkpointPath, params.checkpointManifestSha256, evidence.sha256, opened);
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	return planSha256Of(replan, params.missionId, params.budget, params.checkpointManifestSha256) === replan.planSha256
		? null
		: "the plan that the diagnosis was written for is not the one of this mission";
}

/** Reasons why the project cannot pay for another mission. Empty means it can. */
export function evaluatePodaProjectAdmission(params: {
	readonly link: PodaProjectLink;
	readonly missionId: string;
	readonly authorizationReference: string;
	readonly budget: { readonly maxGrossTokens: number; readonly maxNewTokens: number };
}): string[] {
	const { link, budget } = params;
	let entries: readonly PodaProjectLedgerEntry[];
	try {
		entries = readPodaProjectLedger(link.ledgerPath, link.projectId);
	} catch (err) {
		return [err instanceof Error ? err.message : String(err)];
	}
	const summary = summarizePodaProjectLedger(entries);
	const reasons: string[] = [];
	if (summary.headSha256 !== link.expectedHeadSha256) {
		reasons.push("project ledger changed after this mission was prepared; prepare and authorize it again");
	}
	if (entries.some((entry) => "authorizationReference" in entry && entry.authorizationReference.trim() === params.authorizationReference.trim())) {
		reasons.push(`authorization ${params.authorizationReference} was already used in this project`);
	}
	const last = summary.lastMission;
	if (last && last.status !== "completed") {
		const checkpointManifestSha256 = link.checkpointManifestSha256 ?? null;
		const problem = link.replan
			? replanProblem({ replan: link.replan, entries, checkpointManifestSha256, missionId: params.missionId, budget })
			: "there is no new plan";
		if (problem) {
			reasons.push(`mission ${last.missionId} ended as ${last.status}: recalculate the plan from its evidence before asking for another (${problem})`);
		}
		// A mission that closed has its own work to keep. Starting again from the same input would repeat it.
		if (last.status !== "unclosed" && (link.checkpointManifestSha256 ?? null) === last.checkpointManifestSha256) {
			reasons.push(`mission ${last.missionId} ended as ${last.status}: prepare the next one from its own checkpoint`);
		}
	}
	const raise = link.capsRaiseAuthorizationReference?.trim();
	const ownRaise =
		Boolean(raise) &&
		raise !== params.authorizationReference.trim() &&
		!entries.some(
			(entry) =>
				"authorizationReference" in entry &&
				(entry.authorizationReference.trim() === raise ||
					(entry.kind === "opened" && entry.capsRaiseAuthorizationReference?.trim() === raise)),
		);
	for (const [label, cap, committed, next, previousCap] of [
		["gross", link.caps.maxGrossTokens, summary.committed.grossTokens, budget.maxGrossTokens, summary.caps?.maxGrossTokens],
		["new", link.caps.maxNewTokens, summary.committed.newTokens, budget.maxNewTokens, summary.caps?.maxNewTokens],
	] as const) {
		if (!Number.isSafeInteger(cap) || cap <= 0) {
			reasons.push(`project cap for ${label} tokens must be a positive integer`);
		} else if (committed + next > cap) {
			reasons.push(
				`project cap for ${label} tokens exceeded: ${committed} already counted + ${next} for this mission > ${cap}`,
			);
		}
		if (previousCap !== undefined && cap > previousCap && !ownRaise) {
			reasons.push(`project cap for ${label} tokens was raised from ${previousCap} to ${cap} without its own authorization`);
		}
	}
	return reasons;
}

/** Records the mission before it can spend anything. Throws when it is not admitted. */
export function openPodaProjectMission(params: {
	readonly link: PodaProjectLink;
	readonly missionId: string;
	readonly authorizationReference: string;
	readonly budget: { readonly maxGrossTokens: number; readonly maxNewTokens: number };
	readonly at: string;
}): PodaProjectLedgerEntry {
	const { link } = params;
	return withLedgerLock(link.ledgerPath, () => {
		const reasons = evaluatePodaProjectAdmission(params);
		if (reasons.length > 0) throw new Error(reasons.join("; "));
		return append(
			link.ledgerPath,
			link.projectId,
			{
				kind: "opened",
				missionId: params.missionId,
				authorizationReference: params.authorizationReference,
				budget: { maxGrossTokens: params.budget.maxGrossTokens, maxNewTokens: params.budget.maxNewTokens },
				caps: link.caps,
				capsRaiseAuthorizationReference: link.capsRaiseAuthorizationReference ?? null,
				checkpointManifestSha256: link.checkpointManifestSha256 ?? null,
				replan: link.replan ?? null,
			},
			params.at,
		);
	});
}

/** `confirmed: false` leaves the mission open, so its whole budget stays taken, and notes what was measured. */
export function closePodaProjectMission(params: {
	readonly link: PodaProjectLink;
	readonly opened: PodaProjectLedgerEntry;
	readonly status: string;
	readonly usage: PodaProjectUsage;
	readonly confirmed?: boolean;
	readonly at: string;
}): PodaProjectLedgerEntry {
	assertUsage(params.usage);
	return withLedgerLock(params.link.ledgerPath, () =>
		append(
			params.link.ledgerPath,
			params.link.projectId,
			{
				kind: params.confirmed === false ? "unconfirmed" : "closed",
				missionId: params.opened.missionId,
				openedSha256: params.opened.sha256,
				status: params.status,
				usage: params.usage,
			},
			params.at,
		),
	);
}

// --- Checkpoint between missions ----------------------------------------------

export interface PodaProjectCheckpoint {
	readonly schemaVersion: 1;
	readonly checkpointId: string;
	readonly createdAt: string;
	readonly status: "unapproved_candidate_checkpoint";
	readonly untrusted: true;
	readonly appliedToRepository: false;
	readonly source: {
		readonly missionId: string;
		readonly authorizationReference: string;
		readonly evidence: string;
		readonly note: string;
	};
	readonly files: readonly { readonly path: string; readonly sha256: string; readonly bytes: number }[];
}

/** Copies the listed files of a workspace. Links and files with secrets are refused. */
export function savePodaProjectCheckpoint(params: {
	readonly workspacePath: string;
	readonly paths: readonly string[];
	readonly outputDir: string;
	readonly checkpointId: string;
	readonly source: PodaProjectCheckpoint["source"];
	readonly createdAt: string;
}): { readonly checkpoint: PodaProjectCheckpoint; readonly manifestSha256: string } {
	const manifestFile = join(params.outputDir, "checkpoint.json");
	if (existsSync(manifestFile)) throw new Error(`checkpoint already exists: ${params.outputDir}`);
	const files = params.paths.map((path) => {
		assertRelativePath(path);
		const source = join(params.workspacePath, path);
		if (!lstatSync(source).isFile()) throw new Error(`checkpoint source is not a regular file: ${path}`);
		const content = readFileSync(source);
		const findings = scanFileContent(path, content.toString("utf8"), { includeTests: true });
		if (findings.length > 0) {
			throw new Error(`checkpoint file ${path} was refused: ${findings.map((entry) => entry.ruleId).join(", ")}`);
		}
		const target = join(params.outputDir, "files", path);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(source, target);
		return { path, sha256: sha256(content), bytes: content.length };
	});
	if (files.length === 0) throw new Error("a checkpoint needs at least one file");
	const checkpoint: PodaProjectCheckpoint = {
		schemaVersion: 1,
		checkpointId: params.checkpointId,
		createdAt: params.createdAt,
		status: "unapproved_candidate_checkpoint",
		untrusted: true,
		appliedToRepository: false,
		source: params.source,
		files,
	};
	const text = `${JSON.stringify(checkpoint, null, 2)}\n`;
	writeFileSync(manifestFile, text, "utf8");
	return { checkpoint, manifestSha256: sha256(text) };
}

/** Puts the files in a mission workspace as untrusted input, after checking every hash. */
export function restorePodaProjectCheckpoint(params: {
	readonly checkpointDir: string;
	readonly expectedManifestSha256: string;
	readonly workspacePath: string;
	/** Paths the next mission may write; nothing outside them is restored. */
	readonly authorizedPaths: readonly string[];
}): PodaProjectCheckpoint {
	const text = readFileSync(join(params.checkpointDir, "checkpoint.json"), "utf8");
	if (sha256(text) !== params.expectedManifestSha256) throw new Error("checkpoint manifest hash does not match");
	const checkpoint = JSON.parse(text) as PodaProjectCheckpoint;
	const filesRoot = join(params.checkpointDir, "files");
	const present = listFiles(filesRoot).sort();
	if (present.join("\n") !== checkpoint.files.map((file) => file.path).sort().join("\n")) {
		throw new Error("checkpoint files do not match its manifest");
	}
	for (const file of checkpoint.files) {
		assertRelativePath(file.path);
		const allowed = params.authorizedPaths.some((entry) =>
			entry.endsWith("/**") ? file.path.startsWith(entry.slice(0, -2)) : entry === file.path,
		);
		if (!allowed) throw new Error(`checkpoint file is outside the authorized paths: ${file.path}`);
		if (sha256(readFileSync(join(filesRoot, file.path))) !== file.sha256) {
			throw new Error(`checkpoint file hash does not match: ${file.path}`);
		}
	}
	for (const file of checkpoint.files) {
		const target = join(params.workspacePath, file.path);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(filesRoot, file.path), target);
	}
	return checkpoint;
}

function assertRelativePath(path: string): void {
	if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split("/").includes("..")) {
		throw new Error(`checkpoint path is not a plain relative path: ${path}`);
	}
}

function listFiles(root: string, prefix = ""): string[] {
	return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
		const path = prefix ? `${prefix}/${entry.name}` : entry.name;
		return entry.isDirectory() ? listFiles(root, path) : [path];
	});
}
