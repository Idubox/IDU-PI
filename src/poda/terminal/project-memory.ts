/**
 * What PODA remembers of each project between two openings: the orchestrator it used (CLI, model, effort) and the
 * sessions it opened with each CLI, with their last messages. A CLI that PODA opens clean starts in a folder of PODA's
 * own, so the CLI itself cannot say which of its sessions belong to a project: PODA keeps that list.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { redactSecretsInText } from "../../security-scan.js";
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
	record(cli: string, id: string, user: string, answer: string, context?: number | null, extra?: { readonly cacheTokens?: number | null; readonly costUsd?: number | null }): void;
	/** The size of the session's context at its last answer, or null when it was not measured. */
	context?(cli: string, id: string): number | null;
	/** The saved telemetry of the session (context, cache-read tokens and cumulative costUsd). */
	stats?(cli: string, id: string): { readonly context: number | null; readonly cacheTokens: number | null; readonly costUsd: number | null };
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
	readonly cacheTokens?: number;
	readonly costUsd?: number;
}

interface StoredProject {
	readonly orchestrator?: PodaOrchestratorConfig;
	readonly sessions?: readonly StoredSession[];
}

const MAX_SESSIONS = 40;
const MAX_MESSAGES = 8;
const MAX_TEXT = 1500;
// A save takes milliseconds: a terminal never freezes waiting for another longer than this.
const LOCK_WAIT_MS = 200;
const STALE_LOCK_MS = 10_000;

export function podaProjectMemoryRoot(): string {
	return join(getIduHome(), "poda", "terminal", "projects");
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
	const cacheTokens = typeof session.cacheTokens === "number" && Number.isSafeInteger(session.cacheTokens) && session.cacheTokens >= 0 ? { cacheTokens: session.cacheTokens } : {};
	const costUsd = typeof session.costUsd === "number" && Number.isFinite(session.costUsd) && session.costUsd >= 0 ? { costUsd: session.costUsd } : {};
	return { cli: session.cli, id: session.id, title: session.title, modifiedAt: session.modifiedAt, messages: session.messages.filter(validMessage), ...context, ...cacheTokens, ...costUsd };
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
				writeFileSync(partial, `${JSON.stringify(change(stored), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
				renameSync(partial, path);
			});
		} catch {
			// Not remembering is better than failing the conversation.
		}
	};
	const sessions = (stored: StoredProject | null = read()): StoredSession[] => (Array.isArray(stored?.sessions) ? stored.sessions.map(validSession).filter((session): session is StoredSession => session !== null) : []);
	const clean = (text: string): string => redactSecretsInText(text).slice(0, MAX_TEXT);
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
				const session: StoredSession = {
					cli,
					id,
					title: before?.title || clean(user).replace(/\s+/g, " ").slice(0, 90),
					modifiedAt: new Date().toISOString(),
					messages: messages.slice(-MAX_MESSAGES),
					// An answer without a measure leaves the size unknown: an older one would no longer be true.
					...(typeof context === "number" && Number.isSafeInteger(context) && context > 0 ? { context } : {}),
					...(typeof cacheTokens === "number" && Number.isSafeInteger(cacheTokens) && cacheTokens >= 0 ? { cacheTokens } : {}),
					...(typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd } : before?.costUsd !== undefined ? { costUsd: before.costUsd } : {}),
				};
				const others = list.filter((entry) => !(entry.cli === cli && entry.id === id));
				return { ...project, sessions: [session, ...others].slice(0, MAX_SESSIONS) };
			});
		},
	};
}
