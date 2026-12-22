import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { redactSecretsInText } from "../../security-scan.js";

export interface McpToolCallResult {
	readonly text: string;
	readonly isError: boolean;
}

export interface StdioMcpClient {
	callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult>;
	listTools(): Promise<unknown[]>;
	close(): void;
}

/** How long PODA's server may take to stop its agents before it is killed, while this process is still there: longer than it gives itself. */
const SERVER_LEAVE_MS = 45_000;
/** How long a server may take to start or to list its tools. A call has no such limit: a delegation may be long and is not cut by the clock. */
const ANSWER_MS = 60_000;
/** The end of what the server writes in its error output that is kept, to say why it ended. */
const STDERR_CHARS = 2_000;
/** After the server ended, how long its last answers are waited for: something it started may hold its output open. */
const DRAIN_MS = 1_000;

interface PendingRpc {
	resolve(value: unknown): void;
	reject(error: Error): void;
}

/**
 * Lightweight JSON-RPC 2.0 client over stdio for invoking PODA's `delegate-server.js`.
 * Lazily spawns the server on first request and terminates it cleanly on `close()`.
 */
export function createStdioMcpClient(options: {
	readonly nodePath?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly serverPath?: string;
	readonly policy?: Record<string, string>;
	readonly env?: Record<string, string>;
	readonly cwd?: string;
	/** Default: a minute to start, and another to list its tools. */
	readonly answerMs?: number;
}): StdioMcpClient {
	let child: ChildProcessWithoutNullStreams | null = null;
	let readyPromise: Promise<void> | null = null;
	let nextId = 1;
	const pending = new Map<number, PendingRpc>();
	/** PODA's own server leaves by itself when its input ends, after it stopped the agents it had started. */
	const leavesAlone = Boolean(options.serverPath) && !options.args;
	const answerMs = options.answerMs ?? ANSWER_MS;
	let closed = false;

	const rejectAll = (reason: Error): void => {
		for (const entry of pending.values()) entry.reject(reason);
		pending.clear();
	};

	const ensureStarted = (): Promise<void> => {
		if (closed) return Promise.reject(new Error("MCP client is closed"));
		if (readyPromise) return readyPromise;
		const starting = (async () => {
			const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
			delete cleanEnv.PODA_CMDC_SERVER;
			delete cleanEnv.PODA_CMDC_NODE;
			delete cleanEnv.PODA_CMDC_POLICY;
			delete cleanEnv.PODA_AGY_POLICY;
			Object.assign(cleanEnv, options.policy ?? {}, options.env ?? {});

			const command = options.command ?? options.nodePath ?? process.execPath;
			const args = options.args ? [...options.args] : options.serverPath ? [options.serverPath] : [];
			const proc = spawn(command, args, {
				...(options.cwd ? { cwd: options.cwd } : {}),
				env: cleanEnv,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
				// Windows ends the children of a Node process with it, unless they are detached: the server would die before it stops its agents.
				detached: leavesAlone,
			});
			child = proc;

			const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
			rl.on("line", (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				let msg: { id?: number; result?: unknown; error?: { message?: string } };
				try {
					msg = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: { message?: string } };
				} catch {
					return;
				}
				if (typeof msg.id !== "number") return;
				const waiter = pending.get(msg.id);
				if (!waiter) return;
				pending.delete(msg.id);
				if (msg.error) waiter.reject(new Error(msg.error.message ?? "MCP error"));
				else waiter.resolve(msg.result);
			});

			// Nobody reading it, the server would stop at its next line once the pipe is full.
			let errors = "";
			proc.stderr.setEncoding("utf8").on("data", (chunk: string) => void (errors = (errors + chunk).slice(-STDERR_CHARS)));
			// Writing to a server that has just ended fails here: its end is what tells whoever waits.
			proc.stdin.on("error", () => {});

			/** Once for each server, and only while it is the one in use: another may have taken its place. */
			const gone = (reason: Error): void => {
				if (child !== proc) return;
				readyPromise = null;
				child = null;
				rejectAll(reason);
			};
			const exited = (code: number | null): void => {
				const said = redactSecretsInText(errors.trim());
				gone(new Error(`MCP server exited (${code ?? "null"})${said ? `: ${said}` : ""}`));
			};
			proc.on("error", (err) => gone(err instanceof Error ? err : new Error(String(err))));
			proc.on("close", exited);
			proc.on("exit", (code) => void setTimeout(() => exited(code), DRAIN_MS).unref());

			try {
				await request("initialize", {
					protocolVersion: "2024-11-05",
					capabilities: {},
					clientInfo: { name: "poda-terminal-bridge", version: "1.0.0" },
				}, answerMs);
			} catch (err) {
				// One that did not start is of no use: the next request starts another.
				if (child === proc) {
					gone(err instanceof Error ? err : new Error(String(err)));
					proc.kill();
				}
				throw err;
			}
			notify("notifications/initialized", {});
		})();
		readyPromise = starting;
		// Also when it could not even be launched: a failure is not kept for the next request.
		starting.catch(() => {
			if (readyPromise === starting) readyPromise = null;
		});
		return starting;
	};

	const notify = (method: string, params: Record<string, unknown>): void => {
		if (!child || !child.stdin.writable) return;
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
	};

	/** Without `limitMs` it waits until the server answers or ends, or this client is closed. */
	const request = (method: string, params: Record<string, unknown>, limitMs?: number): Promise<unknown> =>
		new Promise((resolve, reject) => {
			if (!child || !child.stdin.writable) {
				reject(new Error("MCP server process is not running"));
				return;
			}
			const id = nextId++;
			const late = limitMs === undefined ? undefined : setTimeout(() => {
				pending.delete(id);
				reject(new Error(`MCP server did not answer ${method} in ${limitMs} ms`));
			}, limitMs);
			pending.set(id, {
				resolve: (value) => (clearTimeout(late), resolve(value)),
				reject: (reason) => (clearTimeout(late), reject(reason)),
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});

	const close = (): void => {
		closed = true;
		rejectAll(new Error("MCP client closed"));
		if (!child) return;
		const proc = child;
		child = null;
		try {
			proc.stdin.end();
		} catch {
			// Best effort
		}
		const kill = (): void => {
			try {
				proc.kill();
			} catch {
				// Best effort
			}
		};
		// Killed at once, the agents of PODA's server would go on alone.
		if (!leavesAlone) return kill();
		setTimeout(kill, SERVER_LEAVE_MS).unref();
		// Nothing of it holds this process meanwhile. If this one leaves first, the server goes on: it has its own limit to leave.
		proc.unref();
		for (const stream of [proc.stdin, proc.stdout, proc.stderr]) (stream as unknown as { unref?(): void }).unref?.();
	};

	return {
		async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
			await ensureStarted();
			const raw = (await request("tools/call", { name, arguments: args })) as {
				content?: Array<{ type?: string; text?: string }>;
				isError?: boolean;
			};
			const text = (raw.content ?? [])
				.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
				.filter(Boolean)
				.join("\n");
			return { text, isError: Boolean(raw.isError) };
		},
		async listTools(): Promise<unknown[]> {
			await ensureStarted();
			const raw = (await request("tools/list", {}, answerMs)) as { tools?: unknown[] };
			return Array.isArray(raw.tools) ? raw.tools : [];
		},
		close,
	};
}
