/**
 * Memoria: PODA's own memory, so that PODA needs no external Engram to remember.
 *
 * One SQLite file in the IDU home, read with Node's own `node:sqlite`, searched with FTS5 like Engram. For now it is
 * filled from the user's Engram: `importFromEngram` copies what is new or changed, keeping Engram's ids, so an id that
 * an agent saw there means the same here. The agents read it through PODA; writing stays with Engram until PODA takes
 * it over.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { engramPath, memoriaPath } from "./memoria-launch.js";

export { engramPath, memoriaPath };

export interface MemoriaObservation {
	readonly id: number;
	readonly sync_id: string | null;
	readonly session_id: string | null;
	readonly type: string | null;
	readonly title: string;
	readonly content: string;
	readonly project: string | null;
	readonly scope: string | null;
	readonly topic_key: string | null;
	readonly created_at: string;
	readonly updated_at: string | null;
	readonly pinned: number;
}

const SCHEMA = `
create table if not exists observations (
	id integer primary key,
	sync_id text,
	session_id text,
	type text,
	title text not null default '',
	content text not null default '',
	tool_name text,
	project text,
	scope text,
	topic_key text,
	revision_count integer not null default 1,
	created_at text not null default '',
	updated_at text,
	deleted_at text,
	pinned integer not null default 0,
	origin text not null default 'engram'
);
create index if not exists observations_project on observations(project, created_at);
create index if not exists observations_topic on observations(project, topic_key);
create virtual table if not exists observations_fts using fts5(
	title, content, tool_name, type, project, topic_key,
	tokenize='trigram remove_diacritics 1', content='observations', content_rowid='id'
);
create trigger if not exists observations_ai after insert on observations begin
	insert into observations_fts(rowid, title, content, tool_name, type, project, topic_key) values (new.id, new.title, new.content, new.tool_name, new.type, new.project, new.topic_key);
end;
create trigger if not exists observations_ad after delete on observations begin
	insert into observations_fts(observations_fts, rowid, title, content, tool_name, type, project, topic_key) values ('delete', old.id, old.title, old.content, old.tool_name, old.type, old.project, old.topic_key);
end;
create trigger if not exists observations_au after update on observations begin
	insert into observations_fts(observations_fts, rowid, title, content, tool_name, type, project, topic_key) values ('delete', old.id, old.title, old.content, old.tool_name, old.type, old.project, old.topic_key);
	insert into observations_fts(rowid, title, content, tool_name, type, project, topic_key) values (new.id, new.title, new.content, new.tool_name, new.type, new.project, new.topic_key);
end;
create table if not exists sessions (
	id text primary key,
	project text,
	directory text,
	started_at text,
	ended_at text,
	summary text
);
create index if not exists sessions_project on sessions(project, started_at);
create table if not exists user_prompts (
	id integer primary key,
	sync_id text,
	session_id text,
	content text not null default '',
	project text,
	created_at text not null default ''
);
create virtual table if not exists prompts_fts using fts5(
	content, project, tokenize='trigram remove_diacritics 1', content='user_prompts', content_rowid='id'
);
create trigger if not exists prompts_ai after insert on user_prompts begin
	insert into prompts_fts(rowid, content, project) values (new.id, new.content, new.project);
end;
create trigger if not exists prompts_ad after delete on user_prompts begin
	insert into prompts_fts(prompts_fts, rowid, content, project) values ('delete', old.id, old.content, old.project);
end;
create trigger if not exists prompts_au after update on user_prompts begin
	insert into prompts_fts(prompts_fts, rowid, content, project) values ('delete', old.id, old.content, old.project);
	insert into prompts_fts(rowid, content, project) values (new.id, new.content, new.project);
end;
create table if not exists relations (
	id integer primary key,
	sync_id text,
	source_id text,
	target_id text,
	relation text,
	reason text,
	confidence real,
	judgment_status text,
	created_at text,
	updated_at text
);
create table if not exists meta (key text primary key, value text);
`;

/** Opens (and creates) the memoria. Several processes may open it: writes wait their turn instead of failing. */
export function openMemoria(path: string = memoriaPath()): DatabaseSync {
	mkdirSync(dirname(path), { recursive: true });
	const db = new DatabaseSync(path);
	db.exec("pragma journal_mode = wal; pragma busy_timeout = 10000; pragma foreign_keys = off;");
	db.exec(SCHEMA);
	return db;
}

function meta(db: DatabaseSync, key: string): string | null {
	const row = db.prepare("select value from meta where key = ?").get(key) as { value?: string } | undefined;
	return row?.value ?? null;
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
	db.prepare("insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value").run(key, value);
}

function columns(db: DatabaseSync, table: string): Set<string> {
	return new Set((db.prepare(`pragma table_info("${table}")`).all() as { name: string }[]).map((column) => column.name));
}

export interface MemoriaImport {
	readonly observations: number;
	readonly sessions: number;
	readonly prompts: number;
	readonly relations: number;
	/** Rows Engram no longer has, removed here. */
	readonly removed?: number;
}

/**
 * What PODA writes takes ids from here up, so that they never meet the ones copied from Engram, which count from one.
 * An id says where a memory came from, and a copy from Engram never overwrites or removes one of PODA's.
 */
export const PODA_ID_BASE = 1_000_000_000;

/**
 * Engram writes "2026-12-19 18:06:39", with or without a fraction of a second; a "T" would sort after every space.
 * The cursor keeps whole seconds: a change written without the fraction after one written with it is still read.
 */
const STAMP = (column: string): string => `substr(replace(coalesce(${column}, ''), 'T', ' '), 1, 19)`;
const stamp = (value: unknown): string => String(value ?? "").replace("T", " ").slice(0, 19);

/** How long a copy waits for another one: the first copy of a large Engram takes seconds. */
const IMPORT_WAIT_MS = 120_000;

/**
 * Copies from the user's Engram what is new or changed since the last copy. Engram's file is only read. Ids are kept.
 * A row Engram changed (an edit, a soft delete) is copied again, and one that is gone from Engram is removed.
 */
export function importFromEngram(db: DatabaseSync, source: string = engramPath()): MemoriaImport {
	if (!existsSync(source)) return { observations: 0, sessions: 0, prompts: 0, relations: 0 };
	const engram = new DatabaseSync(source, { readOnly: true });
	try {
		engram.exec(`pragma busy_timeout = ${IMPORT_WAIT_MS}`);
		db.exec(`pragma busy_timeout = ${IMPORT_WAIT_MS}`);
		const has = (table: string, column: string): boolean => columns(engram, table).has(column);
		const pick = (table: string, wanted: readonly string[]): string => wanted.map((column) => (has(table, column) ? `"${column}"` : `null as "${column}"`)).join(", ");
		db.exec("begin immediate");
		db.exec("pragma busy_timeout = 10000");
		try {
			// Observations: new ids, or rows whose last change is after the last copy.
			const since = meta(db, "engram.observations.updated") ?? "";
			const maxId = Number(meta(db, "engram.observations.maxId") ?? "0");
			const obsColumns = ["id", "sync_id", "session_id", "type", "title", "content", "tool_name", "project", "scope", "topic_key", "revision_count", "created_at", "updated_at", "deleted_at", "pinned"];
			// Ties with the last copy are read again: a change in the same second must not be lost. A row already copied as
			// it is now is skipped.
			const read = engram
				.prepare(`select ${pick("observations", obsColumns)} from observations where id < ? and (id > ? or ${STAMP("coalesce(updated_at, created_at)")} >= ?) order by id`)
				.all(PODA_ID_BASE, maxId, since) as Record<string, unknown>[];
			const copiedAs = db.prepare("select updated_at, deleted_at, revision_count from observations where id = ?");
			const changed = read.filter((row) => {
				const known = copiedAs.get(Number(row.id)) as { updated_at: unknown; deleted_at: unknown; revision_count: unknown } | undefined;
				return !known || known.updated_at !== (row.updated_at ?? null) || known.deleted_at !== (row.deleted_at ?? null) || Number(known.revision_count) !== Number(row.revision_count ?? 1);
			});
			const upsertObs = db.prepare(
				`insert into observations (${obsColumns.join(", ")}, origin) values (${obsColumns.map(() => "?").join(", ")}, 'engram')
				 on conflict(id) do update set ${obsColumns.filter((column) => column !== "id").map((column) => `${column} = excluded.${column}`).join(", ")}`,
			);
			let lastUpdated = since;
			let lastId = maxId;
			for (const row of changed) {
				upsertObs.run(...obsColumns.map((column) => normalize(column, row[column])));
				const at = stamp(row.updated_at ?? row.created_at);
				if (at > lastUpdated) lastUpdated = at;
				if (Number(row.id) > lastId) lastId = Number(row.id);
			}
			setMeta(db, "engram.observations.updated", lastUpdated);
			setMeta(db, "engram.observations.maxId", String(lastId));

			// Sessions: few and small, copied whole when any is new or ended since.
			const sessionColumns = ["id", "project", "directory", "started_at", "ended_at", "summary"];
			const sessionsSince = meta(db, "engram.sessions.updated") ?? "";
			const sessionsRead = engram
				.prepare(`select ${pick("sessions", sessionColumns)} from sessions where ${STAMP("coalesce(ended_at, started_at)")} >= ?`)
				.all(sessionsSince) as Record<string, unknown>[];
			const sessionAs = db.prepare("select ended_at, summary from sessions where id = ?");
			const sessions = sessionsRead.filter((row) => {
				const known = sessionAs.get(String(row.id)) as { ended_at: unknown; summary: unknown } | undefined;
				return !known || known.ended_at !== (row.ended_at ?? null) || known.summary !== (row.summary ?? null);
			});
			const upsertSession = db.prepare(
				`insert into sessions (${sessionColumns.join(", ")}) values (${sessionColumns.map(() => "?").join(", ")})
				 on conflict(id) do update set ${sessionColumns.filter((column) => column !== "id").map((column) => `${column} = excluded.${column}`).join(", ")}`,
			);
			let sessionStamp = sessionsSince;
			for (const row of sessions) {
				upsertSession.run(...sessionColumns.map((column) => normalize(column, row[column])));
				const at = stamp(row.ended_at ?? row.started_at);
				if (at > sessionStamp) sessionStamp = at;
			}
			setMeta(db, "engram.sessions.updated", sessionStamp);

			// Prompts are only added.
			const promptColumns = ["id", "sync_id", "session_id", "content", "project", "created_at"];
			const promptMax = Number(meta(db, "engram.prompts.maxId") ?? "0");
			const prompts = engram.prepare(`select ${pick("user_prompts", promptColumns)} from user_prompts where id < ? and id > ? order by id`).all(PODA_ID_BASE, promptMax) as Record<string, unknown>[];
			const insertPrompt = db.prepare(`insert or ignore into user_prompts (${promptColumns.join(", ")}) values (${promptColumns.map(() => "?").join(", ")})`);
			let promptLast = promptMax;
			for (const row of prompts) {
				insertPrompt.run(...promptColumns.map((column) => normalize(column, row[column])));
				if (Number(row.id) > promptLast) promptLast = Number(row.id);
			}
			setMeta(db, "engram.prompts.maxId", String(promptLast));

			// Relations between memories, judged or not.
			const relationColumns = ["id", "sync_id", "source_id", "target_id", "relation", "reason", "confidence", "judgment_status", "created_at", "updated_at"];
			const relationsSince = meta(db, "engram.relations.updated") ?? "";
			const relationsRead = engram
				.prepare(`select ${pick("memory_relations", relationColumns)} from memory_relations where id < ? and ${STAMP("coalesce(updated_at, created_at)")} >= ?`)
				.all(PODA_ID_BASE, relationsSince) as Record<string, unknown>[];
			const relationAs = db.prepare("select updated_at, judgment_status, relation from relations where id = ?");
			const relations = relationsRead.filter((row) => {
				const known = relationAs.get(Number(row.id)) as { updated_at: unknown; judgment_status: unknown; relation: unknown } | undefined;
				return !known || known.updated_at !== (row.updated_at ?? null) || known.judgment_status !== (row.judgment_status ?? null) || known.relation !== (row.relation ?? null);
			});
			const upsertRelation = db.prepare(
				`insert into relations (${relationColumns.join(", ")}) values (${relationColumns.map(() => "?").join(", ")})
				 on conflict(id) do update set ${relationColumns.filter((column) => column !== "id").map((column) => `${column} = excluded.${column}`).join(", ")}`,
			);
			let relationStamp = relationsSince;
			for (const row of relations) {
				upsertRelation.run(...relationColumns.map((column) => normalize(column, row[column])));
				const at = stamp(row.updated_at ?? row.created_at);
				if (at > relationStamp) relationStamp = at;
			}
			setMeta(db, "engram.relations.updated", relationStamp);

			// What Engram removed for good is removed here too: a memory, a prompt or a relation it no longer has.
			const removed = forgetRemoved(db, engram, "observations", "observations") + forgetRemoved(db, engram, "user_prompts", "user_prompts") + forgetRemoved(db, engram, "memory_relations", "relations");
			setMeta(db, "engram.importedAt", new Date().toISOString());
			db.exec("commit");
			return { observations: changed.length, sessions: sessions.length, prompts: prompts.length, relations: relations.length, ...(removed ? { removed } : {}) };
		} catch (err) {
			db.exec("rollback");
			throw err;
		}
	} finally {
		engram.close();
	}
}

/**
 * Removes the rows of `target` copied from Engram whose id `source` no longer has. What PODA wrote is never touched.
 * Ids are compared in memory: a few thousand numbers.
 */
function forgetRemoved(db: DatabaseSync, engram: DatabaseSync, source: string, target: string): number {
	const kept = new Set((engram.prepare(`select id from "${source}"`).all() as { id: number }[]).map((row) => Number(row.id)));
	const gone = (db.prepare(`select id from "${target}" where id < ?`).all(PODA_ID_BASE) as { id: number }[]).map((row) => Number(row.id)).filter((id) => !kept.has(id));
	const remove = db.prepare(`delete from "${target}" where id = ?`);
	for (const id of gone) remove.run(id);
	return gone.length;
}

/** SQLite takes only plain values: anything else becomes null, numbers stay numbers. */
function normalize(column: string, value: unknown): string | number | null {
	if (value === undefined || value === null) return column === "title" || column === "content" || column === "created_at" ? "" : column === "pinned" ? 0 : column === "revision_count" ? 1 : null;
	if (typeof value === "number" || typeof value === "string") return value;
	if (typeof value === "bigint") return Number(value);
	return String(value);
}

/**
 * The project of a folder, the way Engram names it: the repository of its `origin` remote, else the folder's name,
 * in lower case.
 */
export function memoriaProject(directory: string): string {
	try {
		const url = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: directory, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000 }).toString().trim();
		const name = url.replace(/\.git$/i, "").split(/[/:\\]/).filter(Boolean).pop();
		if (name) return name.toLowerCase();
	} catch {
		// Not a repository, or no remote: the folder decides.
	}
	return basename(resolve(directory)).toLowerCase();
}

/** The words of a query as FTS5 phrases. Trigrams need three characters: shorter words cannot be searched. */
function ftsQuery(query: string, joiner: "AND" | "OR"): string | null {
	const words = query.normalize("NFC").split(/\s+/).map((word) => word.replace(/["]/g, "").trim()).filter((word) => [...word].length >= 3).slice(0, 12);
	return words.length ? words.map((word) => `"${word}"`).join(` ${joiner} `) : null;
}

export interface MemoriaSearch {
	readonly query: string;
	readonly project?: string;
	readonly type?: string;
	readonly scope?: string;
	readonly limit?: number;
}

/** Search by words: every word first, any word if nothing has them all. Deleted memories are left out. */
/** A number of rows between 1 and `max`; anything else is the default. */
function bounded(limit: unknown, fallback: number, max: number): number {
	const value = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
	return Math.min(Math.max(1, value), max);
}

export function searchMemoria(db: DatabaseSync, params: MemoriaSearch): MemoriaObservation[] {
	const limit = bounded(params.limit, 10, 50);
	const filters: string[] = ["o.deleted_at is null"];
	const values: (string | number)[] = [];
	if (params.project !== undefined) {
		filters.push("o.project = ?");
		values.push(params.project);
	}
	if (params.type) {
		filters.push("o.type = ?");
		values.push(params.type);
	}
	if (params.scope) {
		filters.push("o.scope = ?");
		values.push(params.scope);
	}
	for (const joiner of ["AND", "OR"] as const) {
		const match = ftsQuery(params.query, joiner);
		if (!match) break;
		const rows = db
			.prepare(
				`select o.id, o.sync_id, o.session_id, o.type, o.title, o.content, o.project, o.scope, o.topic_key, o.created_at, o.updated_at, o.pinned
				 from observations_fts f join observations o on o.id = f.rowid
				 where observations_fts match ? and ${filters.join(" and ")}
				 order by o.pinned desc, bm25(observations_fts, 4.0, 1.0, 0.5, 0.5, 0.5, 2.0), o.created_at desc limit ?`,
			)
			.all(match, ...values, limit) as unknown as MemoriaObservation[];
		if (rows.length > 0) return rows;
	}
	// A query of short words only: a plain containment search, where % and _ are only text.
	if (!params.query.trim()) return [];
	const like = `%${params.query.trim().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
	return db
		.prepare(
			`select o.id, o.sync_id, o.session_id, o.type, o.title, o.content, o.project, o.scope, o.topic_key, o.created_at, o.updated_at, o.pinned
			 from observations o where (o.title like ? escape '\\' or o.content like ? escape '\\') and ${filters.join(" and ")} order by o.created_at desc limit ?`,
		)
		.all(like, like, ...values, limit) as unknown as MemoriaObservation[];
}

/** One memory by its id; with `project`, only if it is that project's. */
export function getObservation(db: DatabaseSync, id: number, project?: string): MemoriaObservation | null {
	const row = db.prepare("select id, sync_id, session_id, type, title, content, project, scope, topic_key, created_at, updated_at, pinned from observations where id = ? and deleted_at is null").get(id) as unknown as MemoriaObservation | undefined;
	return row && (project === undefined || row.project === project) ? row : null;
}

export interface MemoriaContext {
	readonly sessions: readonly { readonly id: string; readonly started_at: string | null; readonly summary: string | null }[];
	readonly observations: readonly Pick<MemoriaObservation, "id" | "type" | "title" | "created_at">[];
	readonly prompts: readonly { readonly content: string; readonly created_at: string }[];
}

/** What happened lately in a project: its last sessions, memories and prompts. */
export function memoriaContext(db: DatabaseSync, project: string, limit?: number): MemoriaContext {
	const rows = bounded(limit, 10, 20);
	return {
		sessions: db.prepare("select id, started_at, summary from sessions where project = ? order by started_at desc limit ?").all(project, rows) as unknown as MemoriaContext["sessions"],
		observations: db.prepare("select id, type, title, created_at from observations where project = ? and deleted_at is null order by created_at desc limit ?").all(project, rows * 2) as unknown as MemoriaContext["observations"],
		prompts: db.prepare("select content, created_at from user_prompts where project = ? order by created_at desc limit ?").all(project, rows) as unknown as MemoriaContext["prompts"],
	};
}

export function searchPrompts(db: DatabaseSync, query: string, project?: string, limit?: number): { readonly id: number; readonly content: string; readonly project: string | null; readonly created_at: string }[] {
	const rows = bounded(limit, 10, 50);
	const filter = project !== undefined ? "and p.project = ?" : "";
	for (const joiner of ["AND", "OR"] as const) {
		const match = ftsQuery(query, joiner);
		if (!match) return [];
		const found = db
			.prepare(`select p.id, p.content, p.project, p.created_at from prompts_fts f join user_prompts p on p.id = f.rowid where prompts_fts match ? ${filter} order by bm25(prompts_fts), p.created_at desc limit ?`)
			.all(...(project !== undefined ? [match, project, rows] : [match, rows])) as unknown as { id: number; content: string; project: string | null; created_at: string }[];
		if (found.length) return found;
	}
	return [];
}

/** How much memoria holds: in one project, or in all of them for the user's own `import` command. */
export function memoriaStats(db: DatabaseSync, project?: string): Record<string, number | string | null> {
	const count = (sql: string): number => {
		const scoped = project === undefined ? db.prepare(sql).get() : db.prepare(`${sql} ${sql.includes(" where ") ? "and" : "where"} project = ?`).get(project);
		return Number((scoped as { n: number }).n);
	};
	return {
		...(project === undefined ? {} : { project }),
		observations: count("select count(*) n from observations where deleted_at is null"),
		sessions: count("select count(*) n from sessions"),
		prompts: count("select count(*) n from user_prompts"),
		...(project === undefined ? { relations: count("select count(*) n from relations") } : {}),
		importedFromEngramAt: meta(db, "engram.importedAt"),
	};
}

/** Now, the way Engram writes it: UTC, to the second. */
function now(): string {
	return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function nextPodaId(db: DatabaseSync, table: "observations" | "user_prompts"): number {
	const row = db.prepare(`select max(id) as id from ${table} where id >= ?`).get(PODA_ID_BASE) as { id: number | null };
	return row.id === null ? PODA_ID_BASE : Number(row.id) + 1;
}

export interface MemoriaSave {
	readonly title: string;
	readonly content: string;
	readonly project: string;
	readonly type?: string;
	readonly scope?: string;
	readonly topicKey?: string;
	readonly sessionId?: string;
}

/**
 * Saves a memory written by PODA. With a topic, the project's memory on that topic that PODA wrote is revised instead
 * of adding another, as Engram does. A memory copied from Engram is never revised here: Engram keeps it while it exists.
 */
export function saveObservation(db: DatabaseSync, save: MemoriaSave): { readonly id: number; readonly revised: boolean } {
	const at = now();
	db.exec("begin immediate");
	try {
		const topic = save.topicKey?.trim() || null;
		const existing = topic
			? (db.prepare("select id from observations where project = ? and topic_key = ? and id >= ? and deleted_at is null order by id desc limit 1").get(save.project, topic, PODA_ID_BASE) as { id: number } | undefined)
			: undefined;
		if (existing) {
			db.prepare("update observations set title = ?, content = ?, type = coalesce(?, type), scope = coalesce(?, scope), revision_count = revision_count + 1, updated_at = ? where id = ?").run(
				save.title,
				save.content,
				save.type ?? null,
				save.scope ?? null,
				at,
				existing.id,
			);
			db.exec("commit");
			return { id: Number(existing.id), revised: true };
		}
		const id = nextPodaId(db, "observations");
		db.prepare("insert into observations (id, sync_id, session_id, type, title, content, project, scope, topic_key, revision_count, created_at, updated_at, origin) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'poda')").run(
			id,
			`poda-${id}`,
			save.sessionId ?? null,
			save.type ?? "manual",
			save.title,
			save.content,
			save.project,
			save.scope ?? "project",
			topic,
			at,
			at,
		);
		db.exec("commit");
		return { id, revised: false };
	} catch (err) {
		db.exec("rollback");
		throw err;
	}
}

/**
 * Changes a memory PODA wrote, in its project. One copied from Engram is refused: the next copy would undo the change.
 * A topic another of PODA's memories already has is refused too: a topic names one memory.
 */
export function updateObservation(db: DatabaseSync, id: number, project: string, change: { readonly title?: string; readonly content?: string; readonly type?: string; readonly topicKey?: string }): "updated" | "missing" | "engram" | "topic-taken" {
	if (id < PODA_ID_BASE) return db.prepare("select 1 from observations where id = ? and project = ? and deleted_at is null").get(id, project) ? "engram" : "missing";
	const topic = change.topicKey?.trim() || null;
	db.exec("begin immediate");
	try {
		if (topic && db.prepare("select 1 from observations where project = ? and topic_key = ? and id >= ? and id <> ? and deleted_at is null").get(project, topic, PODA_ID_BASE, id)) {
			db.exec("rollback");
			return "topic-taken";
		}
		// The checks are in the statement itself: a memory deleted meanwhile is not changed.
		const changed = db
			.prepare("update observations set title = coalesce(?, title), content = coalesce(?, content), type = coalesce(?, type), topic_key = coalesce(?, topic_key), revision_count = revision_count + 1, updated_at = ? where id = ? and project = ? and deleted_at is null")
			.run(change.title ?? null, change.content ?? null, change.type ?? null, topic, now(), id, project).changes;
		db.exec("commit");
		return Number(changed) > 0 ? "updated" : "missing";
	} catch (err) {
		db.exec("rollback");
		throw err;
	}
}

/** Deletes softly a memory PODA wrote, in its project: it stops being served and stays in the file. */
export function deleteObservation(db: DatabaseSync, id: number, project: string): "deleted" | "missing" | "engram" {
	if (id < PODA_ID_BASE) return db.prepare("select 1 from observations where id = ? and project = ? and deleted_at is null").get(id, project) ? "engram" : "missing";
	const at = now();
	const changed = db.prepare("update observations set deleted_at = ?, updated_at = ? where id = ? and project = ? and deleted_at is null").run(at, at, id, project).changes;
	return Number(changed) > 0 ? "deleted" : "missing";
}

/** Keeps what the user asked, for the project. */
export function savePrompt(db: DatabaseSync, project: string, content: string, sessionId?: string): number {
	db.exec("begin immediate");
	try {
		const id = nextPodaId(db, "user_prompts");
		db.prepare("insert into user_prompts (id, sync_id, session_id, content, project, created_at) values (?, ?, ?, ?, ?, ?)").run(id, `poda-prompt-${id}`, sessionId ?? null, content, project, now());
		db.exec("commit");
		return id;
	} catch (err) {
		db.exec("rollback");
		throw err;
	}
}
