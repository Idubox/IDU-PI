import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export interface McpToolCallResult {
	readonly text: string;
	readonly isError: boolean;
}

export interface StdioMcpClient {
	callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult>;
	listTools(): Promise<unknown[]>;
	close(): void;
}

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
}): StdioMcpClient {
	let child: ChildProcessWithoutNullStreams | null = null;
	let readyPromise: Promise<void> | null = null;
	let nextId = 1;
	const pending = new Map<number, PendingRpc>();
	let closed = false;

	const rejectAll = (reason: Error): void => {
		for (const entry of pending.values()) entry.reject(reason);
		pending.clear();
	};

	const ensureStarted = (): Promise<void> => {
		if (closed) return Promise.reject(new Error("MCP client is closed"));
		if (readyPromise) return readyPromise;
		readyPromise = (async () => {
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

			proc.on("error", (err) => {
				readyPromise = null;
				child = null;
				rejectAll(err instanceof Error ? err : new Error(String(err)));
			});
			proc.on("close", (code) => {
				readyPromise = null;
				child = null;
				rejectAll(new Error(`delegate-server exited (${code ?? "null"})`));
			});

			await request("initialize", {
				protocolVersion: "2024-11-05",
				capabilities: {},
				clientInfo: { name: "poda-terminal-bridge", version: "1.0.0" },
			});
			notify("notifications/initialized", {});
		})();
		return readyPromise;
	};

	const notify = (method: string, params: Record<string, unknown>): void => {
		if (!child || !child.stdin.writable) return;
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
	};

	const request = (method: string, params: Record<string, unknown>): Promise<unknown> =>
		new Promise((resolve, reject) => {
			if (!child || !child.stdin.writable) {
				reject(new Error("MCP server process is not running"));
				return;
			}
			const id = nextId++;
			pending.set(id, { resolve, reject });
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});

	const close = (): void => {
		closed = true;
		rejectAll(new Error("MCP client closed"));
		if (!child) return;
		try {
			child.stdin.end();
		} catch {
			// Best effort
		}
		try {
			child.kill();
		} catch {
			// Best effort
		}
		child = null;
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
			const raw = (await request("tools/list", {})) as { tools?: unknown[] };
			return Array.isArray(raw.tools) ? raw.tools : [];
		},
		close,
	};
}
