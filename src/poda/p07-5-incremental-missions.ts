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
import { dirname, join } from "node:path";
import { scanFileContent } from "../security-scan.js";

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
	readonly diagnosis: string;
	/** Hash of the evidence that supports it, such as its mission-result.json. */
	readonly evidenceSha256: string;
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

function withLedgerLock<T>(path: string, action: () => T): T {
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
		(sum, entry) => (entry.kind === "opened" ? sum : addUsage(sum, entry.usage)),
		NO_USAGE,
	);
	return {
		headSha256: entries.at(-1)?.sha256 ?? GENESIS,
		missions: entries.filter((entry) => entry.kind !== "closed").length,
		spent,
		/** A mission that never closed counts with its whole budget. */
		committed: {
			grossTokens: unclosed.reduce((sum, entry) => sum + entry.budget.maxGrossTokens, spent.grossTokens),
			newTokens: unclosed.reduce((sum, entry) => sum + entry.budget.maxNewTokens, spent.newTokens),
		},
		unclosedMissions: unclosed.map((entry) => entry.missionId),
		lastMission: lastMissionOf(entries),
		caps: entries.reduce<PodaProjectCaps | null>(
			(caps, entry) => (entry.kind === "opened" ? entry.caps : caps),
			null,
		),
	};
}

/** Reasons why the project cannot pay for another mission. Empty means it can. */
export function evaluatePodaProjectAdmission(params: {
	readonly link: PodaProjectLink;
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
	if (entries.some((entry) => entry.kind !== "closed" && entry.authorizationReference.trim() === params.authorizationReference.trim())) {
		reasons.push(`authorization ${params.authorizationReference} was already used in this project`);
	}
	const last = summary.lastMission;
	if (last && last.status !== "completed") {
		const { replan } = link;
		if (
			replan?.afterMissionSha256 !== last.openedSha256 ||
			!replan.diagnosis?.trim() ||
			!/^[0-9a-f]{64}$/.test(replan.evidenceSha256 ?? "")
		) {
			reasons.push(`mission ${last.missionId} ended as ${last.status}: recalculate the plan from its evidence before asking for another`);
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
				entry.kind !== "closed" &&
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

export function closePodaProjectMission(params: {
	readonly link: PodaProjectLink;
	readonly opened: PodaProjectLedgerEntry;
	readonly status: string;
	readonly usage: PodaProjectUsage;
	readonly at: string;
}): PodaProjectLedgerEntry {
	assertUsage(params.usage);
	return withLedgerLock(params.link.ledgerPath, () =>
		append(
			params.link.ledgerPath,
			params.link.projectId,
			{
				kind: "closed",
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
