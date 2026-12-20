/**
 * Memoria as an MCP server over standard input and output, with Engram's tool names so an agent taught to use Engram
 * uses it the same way. Agents of PODA only read it; started with `--write`, it also saves, for an orchestrator.
 *
 * Before its first answer it copies from Engram what changed since the last copy, so what it serves is current.
 */
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { MEMORIA_SERVER, engramPath, memoriaPath } from "./memoria-launch.js";
import { deleteObservation, getObservation, importFromEngram, memoriaContext, memoriaProject, memoriaStats, openMemoria, saveObservation, savePrompt, searchMemoria, searchPrompts, updateObservation } from "./memoria.js";

export { MEMORIA_SERVER };
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_TEXT_CHARS = 60_000;

export const MEMORIA_TOOLS = [
	{
		name: "mem_search",
		description: "Search this project's memories by words. Returns ids, titles and a snippet; read one whole with mem_get_observation.",
		inputSchema: { type: "object", properties: { query: { type: "string" }, type: { type: "string" }, scope: { type: "string" }, limit: { type: "number" } }, required: ["query"] },
		annotations: { readOnlyHint: true },
	},
	{
		name: "mem_context",
		description: "What happened lately in this project: its last sessions, memories and prompts.",
		inputSchema: { type: "object", properties: { limit: { type: "number" } } },
		annotations: { readOnlyHint: true },
	},
	{
		name: "mem_get_observation",
		description: "One memory of this project, whole, by its id.",
		inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
		annotations: { readOnlyHint: true },
	},
	{
		name: "mem_search_prompts",
		description: "Search what the user asked in earlier sessions of this project.",
		inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] },
		annotations: { readOnlyHint: true },
	},
	{
		name: "mem_current_project",
		description: "The project of the folder this agent works in.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
	{
		name: "mem_stats",
		description: "How many memories this project has, and when memoria last copied from Engram.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
] as const;

/** What only a server started to write offers: the orchestrator's, never an agent's, which only reads. */
export const MEMORIA_WRITE_TOOLS = [
	{
		name: "mem_save",
		description: "Save a memory in this project. With `topic_key`, the memory PODA keeps on that topic is revised instead of adding another.",
		inputSchema: { type: "object", properties: { title: { type: "string" }, content: { type: "string" }, type: { type: "string" }, scope: { type: "string" }, topic_key: { type: "string" }, session_id: { type: "string" } }, required: ["title", "content"] },
		annotations: { readOnlyHint: false, destructiveHint: false },
	},
	{
		name: "mem_update",
		description: "Change a memory PODA saved in this project, by its id. Memories copied from Engram are Engram's to change.",
		inputSchema: { type: "object", properties: { id: { type: "number" }, title: { type: "string" }, content: { type: "string" }, type: { type: "string" }, topic_key: { type: "string" } }, required: ["id"] },
		annotations: { readOnlyHint: false, destructiveHint: false },
	},
	{
		name: "mem_delete",
		description: "Stop serving a memory PODA saved in this project, by its id. It stays in the file.",
		inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
		annotations: { readOnlyHint: false, destructiveHint: true },
	},
	{
		name: "mem_session_summary",
		description: "Save what a session did, for the next one to read in mem_context.",
		inputSchema: { type: "object", properties: { content: { type: "string" }, session_id: { type: "string" } }, required: ["content"] },
		annotations: { readOnlyHint: false, destructiveHint: false },
	},
	{
		name: "mem_save_prompt",
		description: "Keep what the user asked, for later sessions of this project.",
		inputSchema: { type: "object", properties: { content: { type: "string" }, session_id: { type: "string" } }, required: ["content"] },
		annotations: { readOnlyHint: false, destructiveHint: false },
	},
] as const;

/** Longest memory accepted, in characters: one memory is a conclusion, not a log. */
const MAX_SAVE_CHARS = 50_000;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const textResult = (text: string, isError = false): ToolResult => ({ content: [{ type: "text", text: text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n\n[cut]` : text }], ...(isError ? { isError: true } : {}) });

function snippet(text: string, length = 300): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > length ? `${flat.slice(0, length)}…` : flat;
}

/** Copies tried before memoria stops trying and serves what it has. */
const REFRESH_ATTEMPTS = 3;

/**
 * The tools of one agent. An agent sees only the project of the folder it works in: memoria holds every project's
 * memories and prompts, and the project is a boundary, not a choice the agent makes.
 */
export class MemoriaTools {
	private refreshed = false;
	private attempts = 0;
	private refreshError: string | null = null;
	private ownProject: string | null = null;

	/**
	 * `refresh` runs before the first tool: a first copy can take seconds, and a CLI gives up on a slow start. `write`
	 * adds the tools that save.
	 */
	public constructor(
		private readonly db: DatabaseSync,
		private readonly workingDir: string,
		private readonly refresh?: () => void,
		private readonly write = false,
	) {}

	/** The tools this server offers. */
	public list(): readonly (typeof MEMORIA_TOOLS)[number][] | readonly ((typeof MEMORIA_TOOLS)[number] | (typeof MEMORIA_WRITE_TOOLS)[number])[] {
		return this.write ? [...MEMORIA_TOOLS, ...MEMORIA_WRITE_TOOLS] : MEMORIA_TOOLS;
	}

	/** The text of an argument, if it is one: empty or too long is refused by the caller. */
	private static textArg(input: Record<string, unknown>, key: string): string | undefined {
		const value = input[key];
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	}

	private writeTool(name: string, input: Record<string, unknown>, project: string): ToolResult | null {
		const text = (key: string): string | undefined => MemoriaTools.textArg(input, key);
		const tooLong = ["title", "content"].find((key) => (text(key)?.length ?? 0) > MAX_SAVE_CHARS);
		if (tooLong) return textResult(`\`${tooLong}\` is too long (${MAX_SAVE_CHARS} characters at most): save the conclusion, not the log.`, true);
		const sessionId = text("session_id");
		switch (name) {
			case "mem_save": {
				const title = text("title");
				const content = text("content");
				if (!title || !content) return textResult("`title` and `content` are required.", true);
				const topicKey = text("topic_key");
				const type = text("type");
				const scope = text("scope");
				const saved = saveObservation(this.db, { title, content, project, ...(type ? { type } : {}), ...(scope ? { scope } : {}), ...(topicKey ? { topicKey } : {}), ...(sessionId ? { sessionId } : {}) });
				return textResult(`${saved.revised ? "Revised" : "Saved"} memory ${saved.id} in ${project}.`);
			}
			case "mem_update":
			case "mem_delete": {
				const id = Number(input.id);
				if (!Number.isInteger(id) || id <= 0) return textResult("`id` must be a memory's number.", true);
				const title = text("title");
				const content = text("content");
				const type = text("type");
				const topicKey = text("topic_key");
				const outcome =
					name === "mem_delete"
						? deleteObservation(this.db, id, project)
						: updateObservation(this.db, id, project, { ...(title ? { title } : {}), ...(content ? { content } : {}), ...(type ? { type } : {}), ...(topicKey ? { topicKey } : {}) });
				if (outcome === "missing") return textResult(`There is no memory ${id} in ${project}.`, true);
				if (outcome === "engram") return textResult(`Memory ${id} was copied from Engram: change it there, or save a new one here.`, true);
				if (outcome === "topic-taken") return textResult(`Another memory of ${project} already has the topic "${topicKey}": revise that one with mem_save.`, true);
				return textResult(`${outcome === "deleted" ? "Deleted" : "Updated"} memory ${id}.`);
			}
			case "mem_session_summary": {
				const content = text("content");
				if (!content) return textResult("`content` is required.", true);
				const saved = saveObservation(this.db, { title: `Session summary: ${project}`, content, project, type: "session_summary", ...(sessionId ? { sessionId } : {}) });
				return textResult(`Saved the session summary as memory ${saved.id}.`);
			}
			case "mem_save_prompt": {
				const content = text("content");
				if (!content) return textResult("`content` is required.", true);
				return textResult(`Kept prompt ${savePrompt(this.db, project, content, sessionId)}.`);
			}
			default:
				return null;
		}
	}

	private get project(): string {
		this.ownProject ??= memoriaProject(this.workingDir);
		return this.ownProject;
	}

	/** Copies from Engram until one copy works, at most a few times; a failure is kept to be told. */
	private ensureRefreshed(): void {
		if (this.refreshed || !this.refresh || this.attempts >= REFRESH_ATTEMPTS) return;
		this.attempts++;
		try {
			this.refresh();
			this.refreshed = true;
			this.refreshError = null;
		} catch (err) {
			this.refreshError = err instanceof Error ? err.message : String(err);
		}
	}

	/** Nothing found means nothing to find only if the copy worked: otherwise the agent is told why. */
	private empty(text: string): ToolResult {
		return this.refreshError ? textResult(`${text} Memoria could not copy from Engram, so it may be missing memories: ${this.refreshError}`, true) : textResult(text);
	}

	public call(name: unknown, args: unknown): ToolResult {
		const input = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
		const limit = typeof input.limit === "number" ? input.limit : undefined;
		this.ensureRefreshed();
		const project = this.project;
		// A folder without a name (a drive's root) has no project: nothing is served rather than everything.
		if (!project) return textResult("Memoria does not know this folder's project, so it serves nothing here.", true);
		try {
			switch (name) {
				case "mem_search": {
					if (typeof input.query !== "string" || !input.query.trim()) return textResult("`query` is required.", true);
					const rows = searchMemoria(this.db, {
						query: input.query,
						project,
						...(typeof input.type === "string" ? { type: input.type } : {}),
						...(typeof input.scope === "string" ? { scope: input.scope } : {}),
						...(limit ? { limit } : {}),
					});
					if (!rows.length) return this.empty(`No memories match "${input.query}" in ${project}.`);
					return textResult(rows.map((row) => `[${row.id}] (${row.type ?? "?"}) ${row.title} — ${row.created_at}\n  ${snippet(row.content)}`).join("\n\n"));
				}
				case "mem_get_observation": {
					const id = Number(input.id);
					if (!Number.isInteger(id) || id <= 0) return textResult("`id` must be a memory's number.", true);
					const row = getObservation(this.db, id, project);
					if (!row) return textResult(`There is no memory ${id} in ${project}.`, true);
					return textResult(`[${row.id}] (${row.type ?? "?"}) ${row.title}\nproject: ${row.project ?? "?"} · ${row.created_at}${row.topic_key ? ` · topic: ${row.topic_key}` : ""}\n\n${row.content}`);
				}
				case "mem_context": {
					const context = memoriaContext(this.db, project, limit);
					if (!context.sessions.length && !context.observations.length && !context.prompts.length) return this.empty(`${project} has nothing in memoria yet.`);
					const lines = [`## ${project}`, "", "### Sessions", ...context.sessions.map((session) => `- ${session.started_at ?? "?"}${session.summary ? `: ${snippet(session.summary, 200)}` : ""}`), "", "### Memories", ...context.observations.map((row) => `- [${row.id}] (${row.type ?? "?"}) ${row.title} — ${row.created_at}`), "", "### Prompts", ...context.prompts.map((prompt) => `- ${prompt.created_at}: ${snippet(prompt.content, 200)}`)];
					return textResult(lines.join("\n"));
				}
				case "mem_search_prompts": {
					if (typeof input.query !== "string" || !input.query.trim()) return textResult("`query` is required.", true);
					const rows = searchPrompts(this.db, input.query, project, limit);
					return rows.length ? textResult(rows.map((row) => `[${row.id}] ${row.created_at}\n  ${snippet(row.content)}`).join("\n\n")) : this.empty(`No prompts match "${input.query}" in ${project}.`);
				}
				case "mem_current_project":
					return textResult(JSON.stringify({ project, cwd: this.workingDir }));
				case "mem_stats":
					return textResult(JSON.stringify({ ...memoriaStats(this.db, project), ...(this.refreshError ? { copyError: this.refreshError } : {}) }));
				default: {
					const written = this.write && typeof name === "string" ? this.writeTool(name, input, project) : null;
					if (written) return written;
					return textResult(`Unknown tool: ${String(name)}. ${this.write ? "Its tools" : "This memoria only reads"}: ${this.list().map((tool) => tool.name).join(", ")}.`, true);
				}
			}
		} catch (err) {
			return textResult(`Memoria could not do it: ${err instanceof Error ? err.message : String(err)}`, true);
		}
	}
}

/** The loop of the server: one JSON object a line, in and out. Resolves when the input ends. */
export function runMemoriaServer(io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream; readonly tools: MemoriaTools }): Promise<void> {
	const send = (message: object): void => void io.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	const handle = (request: { id?: unknown; method?: unknown; params?: Record<string, unknown> }): void => {
		const reply = (result: unknown): void => (request.id !== undefined ? send({ id: request.id, result }) : undefined);
		switch (request.method) {
			case "initialize":
				return reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: MEMORIA_SERVER, version: "poda" } });
			case "ping":
				return reply({});
			case "tools/list":
				return reply({ tools: io.tools.list() });
			case "tools/call":
				return reply(io.tools.call(request.params?.name, request.params?.arguments));
			default:
				if (typeof request.method === "string" && request.method.startsWith("notifications/")) return;
				if (request.id !== undefined) send({ id: request.id, error: { code: -32601, message: `Method not found: ${String(request.method)}` } });
		}
	};
	return new Promise((finish) => {
		let buffer = "";
		io.input.setEncoding?.("utf8");
		io.input.on("data", (chunk: string | Buffer) => {
			buffer += chunk.toString();
			if (buffer.length > MAX_LINE_CHARS) {
				buffer = "";
				send({ id: null, error: { code: -32600, message: "Request too large" } });
				return;
			}
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line) continue;
				let request: unknown;
				try {
					request = JSON.parse(line);
				} catch {
					send({ id: null, error: { code: -32700, message: "Parse error" } });
					continue;
				}
				if (request && typeof request === "object" && !Array.isArray(request)) handle(request as { id?: unknown; method?: unknown; params?: Record<string, unknown> });
			}
		});
		io.input.on("end", () => finish());
	});
}

/**
 * `poda memoria`: what memoria holds, a copy from Engram now, or memoria served to a CLI. Returns the exit code; while it
 * serves, it ends when the CLI closes its input.
 *
 * - `status` (or nothing): how much it holds and when it last copied.
 * - `import`: copies from Engram what changed.
 * - `serve [--write] [--cwd <folder>]`: the MCP server. With `--write` it also saves: for an orchestrator that uses it
 *   in place of Engram. The project is the one of the folder, by default the one the CLI starts it in.
 */
/** The arguments of `poda memoria`: a command, `--cwd <folder>` and `--write`; anything else is refused. */
export function parseMemoriaArgs(argv: readonly string[]): { readonly command: string; readonly workingDir: string; readonly write: boolean } | { readonly error: string } {
	let command: string | null = null;
	let workingDir: string | null = null;
	let write = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		if (arg === "--cwd") {
			const value = argv[++index];
			if (!value || workingDir !== null) return { error: "`--cwd` takes one folder, once." };
			workingDir = value;
		} else if (arg === "--write") {
			if (write) return { error: "`--write` once." };
			write = true;
		}
		else if (!arg.startsWith("--") && command === null && index === 0) command = arg;
		else return { error: `Unknown argument: ${arg}` };
	}
	// Nothing at all asks what it holds; options alone, as a CLI starts it, serve.
	return { command: command ?? (argv.length === 0 ? "status" : "serve"), workingDir: workingDir ?? process.cwd(), write };
}

export async function runMemoriaCli(argv: readonly string[], out: (line: string) => void = (line) => console.log(line)): Promise<number> {
	const parsed = parseMemoriaArgs(argv);
	if ("error" in parsed) {
		out(`${parsed.error}\nUsage: poda memoria [status | import | serve [--write] [--cwd <folder>]]`);
		return 2;
	}
	const { command, workingDir, write } = parsed;
	const db = openMemoria();
	if (command === "import") {
		const started = Date.now();
		const copied = importFromEngram(db);
		out(JSON.stringify({ copied, ms: Date.now() - started, total: memoriaStats(db) }));
		db.close();
		return 0;
	}
	if (command === "status") {
		out(JSON.stringify({ file: memoriaPath(), engram: existsSync(engramPath()) ? engramPath() : null, ...memoriaStats(db) }, null, 2));
		db.close();
		return 0;
	}
	if (command !== "serve") {
		out("Usage: poda memoria [status | import | serve [--write] [--cwd <folder>]]");
		db.close();
		return 2;
	}
	// What changed in Engram since the last copy, before the first answer. A copy that fails still serves what was
	// copied before.
	const tools = new MemoriaTools(db, workingDir, () => void importFromEngram(db), write);
	await runMemoriaServer({ input: process.stdin, output: process.stdout, tools });
	db.close();
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void runMemoriaCli(process.argv.slice(2)).then((code) => process.exit(code));
}
