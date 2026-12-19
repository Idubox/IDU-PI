/**
 * Memoria as an MCP server over standard input and output, with Engram's tool names so an agent taught to use Engram
 * uses it the same way. For now it only reads: agents of PODA read memory, and writing stays with Engram.
 *
 * Before its first answer it copies from Engram what changed since the last copy, so what it serves is current.
 */
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { MEMORIA_SERVER } from "./memoria-launch.js";
import { getObservation, importFromEngram, memoriaContext, memoriaProject, memoriaStats, openMemoria, searchMemoria, searchPrompts } from "./memoria.js";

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

	/** `refresh` runs before the first tool: a first copy can take seconds, and a CLI gives up on a slow start. */
	public constructor(
		private readonly db: DatabaseSync,
		private readonly workingDir: string,
		private readonly refresh?: () => void,
	) {}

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
				default:
					return textResult(`Unknown tool: ${String(name)}. Memoria only reads for now: ${MEMORIA_TOOLS.map((tool) => tool.name).join(", ")}.`, true);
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
				return reply({ tools: MEMORIA_TOOLS });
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const argv = process.argv.slice(2);
	const at = argv.indexOf("--cwd");
	const workingDir = at >= 0 && argv[at + 1] ? argv[at + 1]! : process.cwd();
	const db = openMemoria();
	if (argv[0] === "import") {
		const started = Date.now();
		const copied = importFromEngram(db);
		console.log(JSON.stringify({ copied, ms: Date.now() - started, total: memoriaStats(db) }));
		db.close();
	} else {
		// What changed in Engram since the last copy, before the first answer. A copy that fails still serves what was
		// copied before.
		const tools = new MemoriaTools(db, workingDir, () => void importFromEngram(db));
		void runMemoriaServer({ input: process.stdin, output: process.stdout, tools }).then(() => {
			db.close();
			process.exit(0);
		});
	}
}
