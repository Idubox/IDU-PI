/**
 * The armario a clean agent carries: one MCP tool, `armario`, through which it asks for what it was not given while it
 * works. It reads a skill or the project's instructions, and starts one of the user's MCP servers to list or call its
 * tools, so the CLI never has to restart. Every request is written to a log that PODA reads after the run to learn.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { unwrapCmdExecutable } from "../../cmdline.js";
import { resolveWorkerMcpLaunch, type WorkerMcpLaunch } from "../../worker-capsule.js";
import { MEMORIA_SERVER, memoriaLaunch } from "../memory/memoria-launch.js";
import { killProcessTreeAsync } from "./process-kill.js";

export const ARMARIO_SERVER = "poda";
export const ARMARIO_TOOL_NAME = "armario";
/** What a read-only Pi worker must be allowed to call: Pi names MCP tools bare or after their server. */
export const ARMARIO_PI_TOOLS = [ARMARIO_TOOL_NAME, `${ARMARIO_SERVER}_${ARMARIO_TOOL_NAME}`] as const;

export const ARMARIO_TOOL = {
	name: ARMARIO_TOOL_NAME,
	description:
		"PODA's armario: what you were not given but can ask for while you work. Call it with no arguments to see what there is. `skill`: read a skill. `instructions: true`: read the project's instructions. `server`: list the tools of an MCP server; add `tool` and `arguments` to call one.",
	inputSchema: {
		type: "object",
		properties: {
			skill: { type: "string", description: "Name of a skill to read." },
			instructions: { type: "boolean", description: "True to read the project's instruction files." },
			server: { type: "string", description: "An MCP server of the armario." },
			tool: { type: "string", description: "A tool of that server to call." },
			arguments: { type: "object", description: "The arguments of that tool." },
		},
		additionalProperties: false,
	},
} as const;

const SKILL_DIRS_PROJECT = [join(".agents", "skills"), join(".pi", "skills"), join(".claude", "skills"), join(".codex", "skills")];
const SKILL_DIRS_HOME = [join(".pi", "agent", "skills"), join(".claude", "skills"), join(".codex", "skills"), join(".agents", "skills")];
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];
const MAX_TEXT_CHARS = 60_000;
const MAX_LINE_CHARS = 64 * 1024 * 1024;
const START_TIMEOUT_MS = 120_000;
const MAX_LISTED_SKILLS = 60;
/** A file the armario reads is read up to here: what it returns is cut shorter still. */
const MAX_READ_BYTES = 256 * 1024;
const MAX_TOOL_PAGES = 20;
/** After the tree of a server is ended, how long to wait for its process to be gone. */
const STOP_GRACE_MS = 5_000;
/** Tools a read-only agent may call though their server does not mark them read-only, as `server:tool`: they only read. */
const KNOWN_READ_TOOLS = new Set(["codegraph:codegraph_explore"]);

/** The real path of `path`, when it is inside the real `root`: a link that leads out of it is not followed. */
function containedReal(root: string, path: string): string | null {
	try {
		const realRoot = realpathSync(root);
		const real = realpathSync(path);
		const from = relative(realRoot, real);
		return from !== "" && !from.startsWith("..") && !isAbsolute(from) ? real : null;
	} catch {
		return null;
	}
}

/** The first `MAX_READ_BYTES` of a file. */
function readHead(path: string, max = MAX_READ_BYTES): string {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(max);
		const length = readSync(fd, buffer, 0, max, 0);
		return buffer.subarray(0, length).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

export interface ArmarioSkill {
	readonly name: string;
	readonly description: string;
	readonly path: string;
}

export interface ArmarioBrokerSpec {
	readonly harness: string;
	readonly homeDir: string;
	readonly workingDir: string;
	/** Where every request is appended, one JSON object a line. */
	readonly logPath: string;
	/** MCP servers the agent may start through the armario. */
	readonly servers: readonly string[];
	/** Skills PODA predicts this task needs: listed first. */
	readonly suggested: readonly string[];
	/** A read-only agent: tools that say they write are refused. */
	readonly readOnly: boolean;
}

/** One request the agent made, as the log keeps it. */
export interface ArmarioRequest {
	readonly at: string;
	readonly kind: "server" | "skill" | "instructions";
	readonly name: string;
	readonly tool?: string;
}

function frontmatter(text: string): { name?: string; description?: string } {
	const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!block) return {};
	const lines = block[1].split(/\r?\n/);
	const field = (key: string): string | undefined => {
		const at = lines.findIndex((line) => line.startsWith(`${key}:`));
		if (at < 0) return undefined;
		const value = lines[at]!.slice(key.length + 1).trim();
		// A block scalar (`>-`, `|`) goes on in the indented lines below.
		if (/^[>|][+-]?$/.test(value)) {
			const body: string[] = [];
			for (const line of lines.slice(at + 1)) {
				if (line.trim() && !/^\s/.test(line)) break;
				body.push(line.trim());
			}
			return body.join(" ").trim() || undefined;
		}
		return value.replace(/^["']|["']$/g, "") || undefined;
	};
	return { name: field("name"), description: field("description") };
}

/** The skills of the project and of the user's harnesses, project first, one per name. Reads only `SKILL.md` heads. */
export function listArmarioSkills(workingDir: string, homeDir: string = homedir()): ArmarioSkill[] {
	const found = new Map<string, ArmarioSkill>();
	const roots = [...SKILL_DIRS_PROJECT.map((dir) => join(workingDir, dir)), ...SKILL_DIRS_HOME.map((dir) => join(homeDir, dir))];
	for (const root of roots) {
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			continue;
		}
		for (const entry of entries) {
			// A skill whose file is a link out of its skills folder is not offered.
			const path = containedReal(root, join(root, entry, "SKILL.md"));
			if (!path) continue;
			try {
				if (!statSync(path).isFile()) continue;
				const head = readHead(path, 4000);
				const meta = frontmatter(head);
				const name = (meta.name || entry).trim();
				if (!name || found.has(name.toLowerCase())) continue;
				found.set(name.toLowerCase(), { name, description: (meta.description || "").replace(/\s+/g, " ").slice(0, 300), path });
			} catch {
				// A skill that cannot be read is not offered.
			}
		}
	}
	return [...found.values()];
}

/** The instruction files at the root of the project, as real paths inside it: a link out of the project is left out. */
export function listArmarioInstructions(workingDir: string): string[] {
	return INSTRUCTION_FILES.map((name) => containedReal(workingDir, join(workingDir, name))).filter((path): path is string => {
		try {
			return path !== null && statSync(path).isFile();
		} catch {
			return false;
		}
	});
}

/** Reads the requests an agent made; lines that do not parse are skipped. */
export function readArmarioRequests(logPath: string): ArmarioRequest[] {
	if (!existsSync(logPath)) return [];
	const out: ArmarioRequest[] = [];
	for (const line of readFileSync(logPath, "utf8").split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as Partial<ArmarioRequest>;
			if ((parsed.kind === "server" || parsed.kind === "skill" || parsed.kind === "instructions") && typeof parsed.name === "string")
				out.push({ at: String(parsed.at ?? ""), kind: parsed.kind, name: parsed.name, ...(typeof parsed.tool === "string" ? { tool: parsed.tool } : {}) });
		} catch {
			// One broken line does not lose the others.
		}
	}
	return out;
}

/** The arguments that start the broker for this spec. */
export function armarioBrokerArgs(scriptPath: string, spec: ArmarioBrokerSpec): string[] {
	return [
		scriptPath,
		"--harness", spec.harness,
		"--home", spec.homeDir,
		"--cwd", spec.workingDir,
		"--log", spec.logPath,
		"--servers", spec.servers.join(","),
		"--suggest", spec.suggested.join(","),
		...(spec.readOnly ? ["--read-only"] : []),
	];
}

export function parseArmarioBrokerArgs(argv: readonly string[]): ArmarioBrokerSpec {
	const value = (flag: string): string => {
		const at = argv.indexOf(flag);
		return at >= 0 && at + 1 < argv.length ? argv[at + 1] : "";
	};
	const list = (flag: string): string[] => value(flag).split(",").map((item) => item.trim()).filter(Boolean);
	return {
		harness: value("--harness"),
		homeDir: value("--home") || homedir(),
		workingDir: value("--cwd") || process.cwd(),
		logPath: value("--log"),
		servers: list("--servers"),
		suggested: list("--suggest"),
		readOnly: argv.includes("--read-only"),
	};
}

interface ToolInfo {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema?: unknown;
	readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
}

/** One of the user's MCP servers, started on the first request and kept until the agent ends. */
class McpChild {
	private readonly proc: ChildProcess;
	private nextId = 1;
	private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	private buffer = "";
	private exited: string | null = null;
	private readonly gone: Promise<void>;
	public tools: ToolInfo[] | null = null;
	public readonly ready: Promise<void>;

	public constructor(launch: WorkerMcpLaunch, env: NodeJS.ProcessEnv, cwd: string) {
		const command = unwrapCmdExecutable(launch.command, launch.args);
		this.proc = spawn(command.command, command.args, { cwd: launch.cwd ?? cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
		this.proc.stdout?.setEncoding("utf8");
		this.proc.stdout?.on("data", (chunk: string) => this.read(chunk));
		this.proc.stdin?.on("error", (err) => this.fail(`its input failed: ${err.message}`));
		this.gone = new Promise((resolve) => {
			this.proc.on("error", (err) => {
				this.fail(err.message);
				resolve();
			});
			this.proc.on("exit", (code) => {
				this.fail(`it ended (code ${code ?? "?"})`);
				resolve();
			});
		});
		this.ready = (async () => {
			await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "poda-armario", version: "1" } }, START_TIMEOUT_MS);
			this.send({ method: "notifications/initialized" });
		})();
		this.ready.catch(() => void this.stop());
	}

	private send(message: object): void {
		this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	}

	private read(chunk: string): void {
		this.buffer += chunk;
		if (this.buffer.length > MAX_LINE_CHARS) {
			this.fail("it sent a message too large");
			void this.stop();
			return;
		}
		let newline = this.buffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			newline = this.buffer.indexOf("\n");
			if (!line) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
			const message = parsed as { id?: unknown; result?: unknown; error?: { message?: string } | null; method?: unknown };
			if (typeof message.id === "number" && this.waiting.has(message.id) && message.method === undefined) {
				const waiter = this.waiting.get(message.id)!;
				this.waiting.delete(message.id);
				if (message.error) waiter.reject(new Error(typeof message.error.message === "string" ? message.error.message : "error"));
				else waiter.resolve(message.result);
			} else if (message.method !== undefined && message.id !== undefined) {
				// The server asks something of its client (sampling, roots): the armario offers none of it.
				this.send({ id: message.id, error: { code: -32601, message: "Not supported by the armario" } });
			}
		}
	}

	private fail(reason: string): void {
		this.exited ??= reason;
		for (const waiter of this.waiting.values()) waiter.reject(new Error(reason));
		this.waiting.clear();
	}

	/** One request; with a deadline, a late answer is dropped and the request is forgotten. */
	public request(method: string, params: unknown, deadlineMs?: number): Promise<unknown> {
		if (this.exited) return Promise.reject(new Error(this.exited));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			let timer: NodeJS.Timeout | undefined;
			const settle = (): void => {
				if (timer) clearTimeout(timer);
				this.waiting.delete(id);
			};
			this.waiting.set(id, {
				resolve: (value) => {
					settle();
					resolve(value);
				},
				reject: (error) => {
					settle();
					reject(error);
				},
			});
			if (deadlineMs) timer = setTimeout(() => this.waiting.get(id)?.reject(new Error(`it did not answer ${method} in ${deadlineMs / 1000} s`)), deadlineMs);
			this.send({ id, method, params });
		});
	}

	/** Ends the server and the processes it started; resolves once it is gone, or after a grace if it will not go. */
	public async stop(): Promise<void> {
		this.fail("the armario closed");
		try {
			this.proc.stdin?.end();
		} catch {
			// Already gone.
		}
		if (this.proc.exitCode === null && this.proc.signalCode === null) {
			if (process.platform === "win32") await killProcessTreeAsync(this.proc.pid);
			else this.proc.kill();
		}
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([this.gone, new Promise<void>((done) => (timer = setTimeout(done, STOP_GRACE_MS)))]);
		if (timer) clearTimeout(timer);
	}
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const textResult = (text: string, isError = false): ToolResult => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

function cut(text: string): string {
	return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n\n[cut at ${MAX_TEXT_CHARS} characters]` : text;
}

/** The armario of one agent. Never throws from `call`. */
export class ArmarioBroker {
	private readonly children = new Map<string, McpChild>();
	private skillsCache: ArmarioSkill[] | null = null;

	/** The tool as this agent sees it: a read-only agent's armario says it only reads, because that is what it allows. */
	public tool(): typeof ARMARIO_TOOL & { annotations: { readOnlyHint: boolean; destructiveHint: boolean } } {
		return { ...ARMARIO_TOOL, annotations: { readOnlyHint: this.spec.readOnly, destructiveHint: !this.spec.readOnly } };
	}

	public constructor(
		private readonly spec: ArmarioBrokerSpec,
		// Memoria is PODA's own: started from PODA, never from the user's configuration.
		private readonly launchOf: (server: string) => WorkerMcpLaunch | null = (server) => (server.toLowerCase() === MEMORIA_SERVER ? memoriaLaunch(spec.workingDir) : resolveWorkerMcpLaunch(spec.harness, server, { homeDir: spec.homeDir })),
	) {}

	private skills(): ArmarioSkill[] {
		this.skillsCache ??= listArmarioSkills(this.spec.workingDir, this.spec.homeDir);
		return this.skillsCache;
	}

	private log(request: Omit<ArmarioRequest, "at">): void {
		if (!this.spec.logPath) return;
		try {
			mkdirSync(dirname(this.spec.logPath), { recursive: true });
			appendFileSync(this.spec.logPath, `${JSON.stringify({ at: new Date().toISOString(), ...request })}\n`, "utf8");
		} catch {
			// Not learning from a request is better than failing it.
		}
	}

	/**
	 * Whether a read-only agent may call this tool. Refused unless known to read: marked read-only by its server and not
	 * destructive, a tool known to only read, or Engram, which the armario starts with its read-only tools alone.
	 */
	private readable(server: string, tool: ToolInfo): boolean {
		if (tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false) return false;
		return tool.annotations?.readOnlyHint === true || KNOWN_READ_TOOLS.has(`${server.toLowerCase()}:${tool.name}`) || server.toLowerCase() === "engram";
	}

	private server(name: string): string | undefined {
		return this.spec.servers.find((server) => server.toLowerCase() === name.toLowerCase());
	}

	/** The child's environment: the user's own home, even when the CLI's capsule moved it. */
	private childEnv(launch: WorkerMcpLaunch): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = { ...process.env };
		const movedHome = env.HOME !== undefined && resolve(env.HOME) !== resolve(this.spec.homeDir);
		if (movedHome) for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "OPENCODE_CONFIG", "OPENCODE_DB"]) delete env[key];
		env.HOME = this.spec.homeDir;
		if (process.platform === "win32") env.USERPROFILE = this.spec.homeDir;
		return { ...env, ...(launch.env ?? {}) };
	}

	private async child(name: string): Promise<McpChild> {
		let child = this.children.get(name);
		if (!child) {
			const launch = this.launchOf(name);
			if (!launch) throw new Error(`${name} cannot be started from here`);
			child = new McpChild(launch, this.childEnv(launch), this.spec.workingDir);
			this.children.set(name, child);
			child.ready.catch(() => this.children.delete(name));
		}
		await child.ready;
		if (!child.tools) {
			const tools: ToolInfo[] = [];
			let cursor: string | undefined;
			for (let page = 0; page < MAX_TOOL_PAGES; page++) {
				const listed = (await child.request("tools/list", cursor ? { cursor } : {}, START_TIMEOUT_MS)) as { tools?: unknown; nextCursor?: unknown } | undefined;
				if (Array.isArray(listed?.tools)) for (const tool of listed.tools) if (tool && typeof tool === "object" && typeof (tool as ToolInfo).name === "string") tools.push(tool as ToolInfo);
				cursor = typeof listed?.nextCursor === "string" && listed.nextCursor ? listed.nextCursor : undefined;
				if (!cursor) break;
			}
			child.tools = tools;
		}
		return child;
	}

	private catalog(): string {
		const lines = ["PODA's armario: what you can ask for, besides what you already have."];
		lines.push(
			this.spec.servers.length
				? `MCP servers: ${this.spec.servers.join(", ")}. Call with \`server\` to see its tools, then with \`server\`, \`tool\` and \`arguments\` to use one.`
				: "MCP servers: none.",
		);
		const suggested = new Set(this.spec.suggested.map((name) => name.toLowerCase()));
		const skills = [...this.skills()].sort((a, b) => Number(suggested.has(b.name.toLowerCase())) - Number(suggested.has(a.name.toLowerCase())));
		if (skills.length) {
			lines.push("Skills (call with `skill`):");
			for (const skill of skills.slice(0, MAX_LISTED_SKILLS)) lines.push(`- ${skill.name}${suggested.has(skill.name.toLowerCase()) ? " (suggested)" : ""}${skill.description ? `: ${skill.description}` : ""}`);
			if (skills.length > MAX_LISTED_SKILLS) lines.push(`- and ${skills.length - MAX_LISTED_SKILLS} more: ask for one by name.`);
		} else lines.push("Skills: none.");
		const instructions = listArmarioInstructions(this.spec.workingDir);
		lines.push(instructions.length ? `Project instructions: ${instructions.map((path) => path.split(/[\\/]/).pop()).join(", ")}. Call with \`instructions: true\`.` : "Project instructions: none.");
		return lines.join("\n");
	}

	public async call(args: unknown): Promise<ToolResult> {
		const input = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
		try {
			if (typeof input.skill === "string" && input.skill.trim()) {
				const wanted = input.skill.trim().toLowerCase();
				const skill = this.skills().find((entry) => entry.name.toLowerCase() === wanted);
				if (!skill) return textResult(`There is no skill "${input.skill}".\n\n${this.catalog()}`, true);
				const body = readHead(skill.path);
				this.log({ kind: "skill", name: skill.name });
				return textResult(cut(`${body}\n\n[Its folder, for the files it names: ${dirname(skill.path)}]`));
			}
			if (input.instructions === true) {
				const files = listArmarioInstructions(this.spec.workingDir);
				if (!files.length) return textResult("This project has no instruction files.", true);
				const body = files.map((path) => `# ${path}\n\n${readHead(path)}`).join("\n\n");
				this.log({ kind: "instructions", name: "project" });
				return textResult(cut(body));
			}
			if (typeof input.server === "string" && input.server.trim()) {
				const name = this.server(input.server.trim());
				if (!name) return textResult(`The armario has no server "${input.server}".\n\n${this.catalog()}`, true);
				const toolName = typeof input.tool === "string" ? input.tool.trim() : "";
				const child = await this.child(name);
				const tools = child.tools ?? [];
				// Only what worked is written: a refused or failed request must not teach the decider to hand that server over.
				if (!toolName) {
					const listed = tools.map((tool) => `- ${tool.name}${tool.description ? `: ${tool.description.replace(/\s+/g, " ").slice(0, 400)}` : ""}${this.spec.readOnly && !this.readable(name, tool) ? " (changes things: not for this agent)" : ""}\n  arguments: ${JSON.stringify(tool.inputSchema ?? {})}`);
					this.log({ kind: "server", name });
					return textResult(cut(`Tools of ${name}. Call one with \`server: "${name}"\`, \`tool\` and \`arguments\`:\n${listed.join("\n")}`));
				}
				const tool = tools.find((entry) => entry.name === toolName);
				if (!tool) return textResult(`${name} has no tool "${toolName}". Its tools: ${tools.map((entry) => entry.name).join(", ")}.`, true);
				if (this.spec.readOnly && !this.readable(name, tool))
					return textResult(`${name}.${toolName} does not say it only reads, and this agent only reads.`, true);
				const toolArgs = typeof input.arguments === "object" && input.arguments !== null && !Array.isArray(input.arguments) ? input.arguments : {};
				const result = (await child.request("tools/call", { name: toolName, arguments: toolArgs })) as ToolResult;
				// A tool that answered with an error did not do what was asked: it teaches nothing.
				if (result?.isError !== true) this.log({ kind: "server", name, tool: toolName });
				return result;
			}
			return textResult(this.catalog());
		} catch (err) {
			return textResult(`The armario could not do it: ${err instanceof Error ? err.message : String(err)}`, true);
		}
	}

	/** Ends every server it started; resolves once they are gone. */
	public async close(): Promise<void> {
		const stopping = [...this.children.values()].map((child) => child.stop());
		this.children.clear();
		await Promise.all(stopping);
	}
}

/** The loop of the server: one JSON object a line, in and out. Resolves when the input ends. */
export function runArmarioBroker(io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream; readonly broker: ArmarioBroker }): Promise<void> {
	const send = (message: object): void => void io.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	const pending = new Set<Promise<void>>();
	const handle = async (request: { id?: unknown; method?: unknown; params?: Record<string, unknown> }): Promise<void> => {
		const reply = (result: unknown): void => (request.id !== undefined ? send({ id: request.id, result }) : undefined);
		switch (request.method) {
			case "initialize":
				return reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: ARMARIO_SERVER, version: "armario" } });
			case "ping":
				return reply({});
			case "tools/list":
				return reply({ tools: [io.broker.tool()] });
			case "tools/call":
				if (request.params?.name !== ARMARIO_TOOL_NAME) return reply(textResult(`Unknown tool: ${String(request.params?.name)}`, true));
				return reply(await io.broker.call(request.params?.arguments));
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
				let request: { id?: unknown; method?: unknown; params?: Record<string, unknown> } | null = null;
				try {
					request = JSON.parse(line);
				} catch {
					send({ id: null, error: { code: -32700, message: "Parse error" } });
				}
				if (!request || typeof request !== "object" || Array.isArray(request)) continue;
				const running: Promise<void> = handle(request).catch(() => undefined).finally(() => pending.delete(running));
				pending.add(running);
			}
		});
		io.input.on("end", () => {
			// The agent is gone: its servers are ended first, so a request that never answers cannot hold the armario open.
			void io.broker
				.close()
				.then(() => Promise.all(pending))
				.then(() => finish());
		});
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const spec = parseArmarioBrokerArgs(process.argv.slice(2));
	void runArmarioBroker({ input: process.stdin, output: process.stdout, broker: new ArmarioBroker(spec) }).then(() => process.exit(0));
}
