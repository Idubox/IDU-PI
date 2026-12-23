/**
 * What PODA remembers of each project between two openings: the orchestrator it used (CLI, model, effort) and the
 * sessions it opened with each CLI, with their last messages. A CLI that PODA opens clean starts in a folder of PODA's
 * own, so the CLI itself cannot say which of its sessions belong to a project: PODA keeps that list.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { renameOver } from "../../json-file.js";
import { redactSecretsInText } from "../../security-scan.js";
import { podaLearningDir } from "./delegations.js";
import type { PodaCliSession, PodaSessionMessage } from "./info.js";
import type { PodaOrchestratorConfig } from "./orchestrator.js";
import type { PodaRememberedSession } from "./recall.js";

export interface PodaProjectMemory {
	/** The orchestrator of the last opening, or null. */
	orchestrator(): PodaOrchestratorConfig | null;
	saveOrchestrator(config: PodaOrchestratorConfig): void;
	/** The sessions PODA opened with this CLI in the project. Newest first. */
	sessions(cli: string): readonly PodaCliSession[];
	tail(cli: string, id: string): readonly PodaSessionMessage[];
	/** One exchange of a session: the user's message and the answer, and how large its context, cache and cost were then. */
	record(cli: string, id: string, user: string, answer: string, context?: number | null, extra?: { readonly cacheTokens?: number | null; readonly costUsd?: number | null; readonly contextLimit?: number | null; readonly modelId?: string | null }): void;
	/** The size of the session's context at its last answer, or null when it was not measured. */
	context?(cli: string, id: string): number | null;
	/** The saved telemetry of the session (context, cache-read tokens, cumulative costUsd and confirmed model window). */
	stats?(cli: string, id: string): { readonly context: number | null; readonly cacheTokens: number | null; readonly costUsd: number | null; readonly contextLimit?: number | null; readonly modelId?: string | null };
	/** Every session it remembers, of any CLI, with its last exchanges. Newest first. */
	recent?(): readonly PodaRememberedSession[];
}

interface StoredSession {
	readonly cli: string;
	readonly id: string;
	readonly title: string;
	readonly modifiedAt: string;
	readonly messages: readonly PodaSessionMessage[];
	readonly context?: number;
	readonly contextLimit?: number;
	readonly modelId?: string;
	readonly cacheTokens?: number;
	readonly costUsd?: number;
}

interface StoredProject {
	readonly orchestrator?: PodaOrchestratorConfig;
	readonly sessions?: readonly StoredSession[];
}

const MAX_SESSIONS = 40;
const MAX_MESSAGES = 20;
const MAX_TEXT = 40_000;
const MAX_SESSION_CHARS = 200_000;
/** The most recent sessions keep their text whole; older ones keep a short version so the file does not grow without bound. */
const FULL_RECENT_SESSIONS = 5;
const OLDER_TEXT = 1_500;
// A save takes milliseconds: a terminal never freezes waiting for another longer than this.
const LOCK_WAIT_MS = 200;
const STALE_LOCK_MS = 10_000;

const cutMarker = (missing: number): string => `\n… [cut: ${missing} characters]`;

/** Cuts one stored message to `max` characters, including its cut mark, saying how many characters are missing (also when cut again). */
export function cutSessionText(text: string, max = MAX_TEXT): string {
	if (text.length <= max) return text;
	const previous = /\n… \[cut: (\d+) characters\]$/.exec(text);
	const base = previous ? text.slice(0, text.length - previous[0].length) : text;
	const missing = previous ? Number(previous[1]) : 0;
	const total = base.length + missing;
	let keep = Math.min(base.length, max);
	for (let tries = 0; tries < 32; tries++) {
		const candidate = keep === 0 ? cutMarker(total) : `${base.slice(0, keep)}${keep < total ? cutMarker(total - keep) : ""}`;
		if (candidate.length <= max) return candidate;
		keep = Math.max(0, keep - (candidate.length - max));
	}
	const marker = cutMarker(total);
	return (keep > 0 ? `${base.slice(0, keep)}${marker}` : marker).slice(0, max);
}

/**
 * Keeps the last messages, each up to `maxText` characters, and drops the oldest when the session passes `maxTotal`.
 * A cut message says how much is missing, and so does the oldest kept one when earlier messages were dropped.
 */
export function trimSessionMessages(messages: readonly PodaSessionMessage[], maxText = MAX_TEXT, maxMessages = MAX_MESSAGES, maxTotal = MAX_SESSION_CHARS): PodaSessionMessage[] {
	const source = messages.map((message) => ({ role: message.role, text: message.text }));
	// What an earlier save already dropped stays counted when its marker is kept or replaced.
	let dropped = 0;
	let droppedChars = 0;
	const leading = /^… \[(\d+) earlier messages? omitted: (\d+) characters\]\n\n/.exec(source[0]?.text ?? "");
	if (leading) {
		dropped = Number(leading[1]);
		droppedChars = Number(leading[2]);
		source[0] = { ...source[0]!, text: source[0]!.text.slice(leading[0].length) };
	}
	const cut = source.map((message) => ({ role: message.role, text: cutSessionText(message.text, maxText) }));
	let kept = cut.slice(-maxMessages);
	for (const message of cut.slice(0, Math.max(0, cut.length - maxMessages))) {
		dropped += 1;
		droppedChars += message.text.length;
	}
	const marker = (): string => (dropped > 0 ? `… [${dropped} earlier message${dropped === 1 ? "" : "s"} omitted: ${droppedChars} characters]\n\n` : "");
	const total = (): number => kept.reduce((sum, message) => sum + message.text.length, 0) + marker().length;
	while (kept.length > 1 && total() > maxTotal) {
		const oldest = kept.shift()!;
		dropped += 1;
		droppedChars += oldest.text.length;
	}
	if (kept.length > 0) {
		// The omission mark also lives inside the first message, so it reserves room in the individual cap too.
		const mark = marker();
		const individualRoom = Math.max(0, maxText - mark.length);
		if (kept[0]!.text.length > individualRoom) kept[0] = { ...kept[0]!, text: cutSessionText(kept[0]!.text, individualRoom) };
		const totalRoom = Math.max(0, maxTotal - mark.length);
		if (mark.length + kept[0]!.text.length > maxTotal) kept[0] = { ...kept[0]!, text: cutSessionText(kept[0]!.text, totalRoom) };
		if (mark) kept = [{ ...kept[0]!, text: `${mark}${kept[0]!.text}` }, ...kept.slice(1)];
	}
	return kept;
}

export function podaProjectMemoryRoot(): string {
	return join(podaLearningDir(), "terminal", "projects");
}

function projectKey(dir: string): string {
	const full = resolve(dir);
	return process.platform === "win32" ? full.toLowerCase() : full;
}

/** One file per project: two terminals of different projects never write the same file. */
export function podaProjectMemoryFile(workingDir: string, root = podaProjectMemoryRoot()): string {
	return join(root, `${createHash("sha256").update(projectKey(workingDir)).digest("hex").slice(0, 32)}.json`);
}

const isText = (value: unknown, max = 400): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

function validConfig(value: unknown): PodaOrchestratorConfig | null {
	const config = value as Partial<PodaOrchestratorConfig> | null;
	return config && isText(config.cli, 60) && isText(config.profile, 60) && isText(config.model) && isText(config.effort, 40) ? { cli: config.cli, profile: config.profile, model: config.model, effort: config.effort } : null;
}

function validMessage(value: unknown): value is PodaSessionMessage {
	const message = value as Partial<PodaSessionMessage> | null;
	return Boolean(message) && (message!.role === "user" || message!.role === "assistant") && typeof message!.text === "string";
}

function validSession(value: unknown): StoredSession | null {
	const session = value as Partial<StoredSession> | null;
	if (!session || !isText(session.cli, 60) || !isText(session.id) || typeof session.title !== "string" || typeof session.modifiedAt !== "string" || !Array.isArray(session.messages)) return null;
	const context = typeof session.context === "number" && Number.isSafeInteger(session.context) && session.context > 0 ? { context: session.context } : {};
	const contextLimit = typeof session.contextLimit === "number" && Number.isSafeInteger(session.contextLimit) && session.contextLimit > 0 ? { contextLimit: session.contextLimit } : {};
	const modelId = typeof session.modelId === "string" && session.modelId.trim() && session.modelId.length <= 200 ? { modelId: session.modelId.trim() } : {};
	const cacheTokens = typeof session.cacheTokens === "number" && Number.isSafeInteger(session.cacheTokens) && session.cacheTokens >= 0 ? { cacheTokens: session.cacheTokens } : {};
	const costUsd = typeof session.costUsd === "number" && Number.isFinite(session.costUsd) && session.costUsd >= 0 ? { costUsd: session.costUsd } : {};
	return { cli: session.cli, id: session.id, title: session.title, modifiedAt: session.modifiedAt, messages: session.messages.filter(validMessage), ...context, ...contextLimit, ...modelId, ...cacheTokens, ...costUsd };
}

const sleep = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Kept in a file per project in PODA's home. A damaged file is treated as empty and replaced at the next save; one
 * that cannot be read now is left alone. Two terminals of the same project take turns through a lock.
 */
export function filePodaProjectMemory(workingDir: string, root = podaProjectMemoryRoot()): PodaProjectMemory {
	const path = podaProjectMemoryFile(workingDir, root);
	/** Null when the file is there but could not be read: nothing is written over it then. */
	const read = (): StoredProject | null => {
		let text: string;
		try {
			if (!existsSync(path)) return {};
			text = readFileSync(path, "utf8");
		} catch {
			return null;
		}
		try {
			const parsed = JSON.parse(text) as StoredProject;
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
		} catch {
			return {};
		}
	};
	const locked = (work: () => void): void => {
		const lock = `${path}.lock`;
		mkdirSync(dirname(path), { recursive: true });
		const deadline = Date.now() + LOCK_WAIT_MS;
		// Whose lock it is: only its owner lets it go, even after another took over a stale one.
		const owner = `${process.pid}:${randomUUID()}`;
		for (;;) {
			try {
				const fd = openSync(lock, "wx");
				try {
					writeFileSync(fd, owner);
				} finally {
					closeSync(fd);
				}
				break;
			} catch {
				try {
					// A terminal that died while it held the lock does not hold it forever.
					if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmSync(lock, { force: true });
				} catch {
					// Gone in the meantime: try again.
				}
				if (Date.now() > deadline) return;
				sleep(20);
			}
		}
		try {
			work();
		} finally {
			try {
				if (readFileSync(lock, "utf8") === owner) rmSync(lock, { force: true });
			} catch {
				// Already gone.
			}
		}
	};
	const update = (change: (project: StoredProject) => StoredProject): void => {
		try {
			locked(() => {
				const stored = read();
				if (stored === null) return;
				const partial = `${path}.${process.pid}.tmp`;
				try {
					writeFileSync(partial, `${JSON.stringify(change(stored), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
					renameOver(partial, path);
				} finally {
					rmSync(partial, { force: true });
				}
			});
		} catch {
			// Not remembering is better than failing the conversation.
		}
	};
	const sessions = (stored: StoredProject | null = read()): StoredSession[] => (Array.isArray(stored?.sessions) ? stored.sessions.map(validSession).filter((session): session is StoredSession => session !== null) : []);
	const clean = (text: string): string => redactSecretsInText(text);
	const compact = (session: StoredSession): StoredSession =>
		session.messages.some((message) => message.text.length > OLDER_TEXT)
			? { ...session, messages: session.messages.map((message) => ({ role: message.role, text: cutSessionText(message.text, OLDER_TEXT) })) }
			: session;
	return {
		orchestrator: () => validConfig(read()?.orchestrator),
		saveOrchestrator: (config) => {
			const valid = validConfig(config);
			if (valid) update((project) => ({ ...project, orchestrator: valid }));
		},
		sessions: (cli) =>
			sessions()
				.filter((session) => session.cli === cli)
				.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
				.map((session) => ({ id: session.id, modifiedAt: session.modifiedAt, title: session.title, bytes: 0, origin: "sdk" as const })),
		recent: () =>
			sessions()
				.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
				.map((session) => ({ cli: session.cli, id: session.id, title: session.title, modifiedAt: session.modifiedAt, messages: session.messages })),
		tail: (cli, id) => sessions().find((session) => session.cli === cli && session.id === id)?.messages ?? [],
		context: (cli, id) => sessions().find((session) => session.cli === cli && session.id === id)?.context ?? null,
		stats: (cli, id) => {
			const match = sessions().find((session) => session.cli === cli && session.id === id);
			return {
				context: match?.context ?? null,
				cacheTokens: match?.cacheTokens ?? null,
				costUsd: match?.costUsd ?? null,
				...(match?.contextLimit !== undefined ? { contextLimit: match.contextLimit } : {}),
				...(match?.modelId !== undefined ? { modelId: match.modelId } : {}),
			};
		},
		record: (cli, id, user, answer, context, extra) => {
			if (!isText(cli, 60) || !isText(id)) return;
			update((project) => {
				const list = sessions(project);
				const before = list.find((session) => session.cli === cli && session.id === id);
				const messages: PodaSessionMessage[] = [...(before?.messages ?? []), { role: "user", text: clean(user) }, { role: "assistant", text: clean(answer) }];
				const cacheTokens = extra?.cacheTokens;
				const costUsd = extra?.costUsd;
				const contextLimit =
					extra?.contextLimit === undefined
						? before?.contextLimit
						: typeof extra.contextLimit === "number" && Number.isSafeInteger(extra.contextLimit) && extra.contextLimit > 0
							? extra.contextLimit
							: undefined;
				const modelId =
					extra?.modelId === undefined
						? before?.modelId
						: typeof extra.modelId === "string" && extra.modelId.trim() && extra.modelId.length <= 200
							? extra.modelId.trim()
							: undefined;
				const session: StoredSession = {
					cli,
					id,
					title: before?.title || clean(user).replace(/\s+/g, " ").slice(0, 90),
					modifiedAt: new Date().toISOString(),
					messages: trimSessionMessages(messages),
					// An answer without a measure leaves the size unknown: an older one would no longer be true.
					...(typeof context === "number" && Number.isSafeInteger(context) && context > 0 ? { context } : {}),
					...(contextLimit !== undefined ? { contextLimit } : {}),
					...(modelId !== undefined ? { modelId } : {}),
					...(typeof cacheTokens === "number" && Number.isSafeInteger(cacheTokens) && cacheTokens >= 0 ? { cacheTokens } : {}),
					...(typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd } : before?.costUsd !== undefined ? { costUsd: before.costUsd } : {}),
				};
				const others = list.filter((entry) => !(entry.cli === cli && entry.id === id));
				// Full text in the five most recent sessions; the older ones keep a marked short version.
				const ordered = [session, ...others].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, MAX_SESSIONS);
				return { ...project, sessions: ordered.map((entry, index) => (index < FULL_RECENT_SESSIONS ? entry : compact(entry))) };
			});
		},
	};
}
