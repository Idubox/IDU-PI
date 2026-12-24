import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { unwrapCmdExecutable } from "../../cmdline.js";
import { AGY_OWN_TOOLS } from "./clean-clis.js";
import { PODA_DO_TOOL } from "./delegate-server.js";
import { createStdioMcpClient, type StdioMcpClient } from "./mcp-client.js";

/** The hook that refuses a tool answers in milliseconds and agy waits 5 s for it: past this, the tool is running. */
const HOOK_ANSWER_MS = 6_000;

interface BridgeArgs {
	readonly agyCmd: string;
	readonly appDataDir: string;
	readonly geminiDir: string;
	readonly cwd: string;
	readonly serverPath: string;
	readonly mcpConfigPath: string;
	readonly worker: boolean;
	readonly mode: string;
	readonly prompt: string | null;
	readonly nodePath: string;
	readonly model: string;
	readonly effort: string;
	readonly sessionId: string | null;
}

function parseBridgeArgs(argv: readonly string[]): BridgeArgs {
	const map = new Map<string, string>();
	const flags = new Set<string>();
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		if (!flag?.startsWith("--")) continue;
		const eq = flag.indexOf("=");
		if (eq > 0) {
			map.set(flag.slice(2, eq), flag.slice(eq + 1));
		} else {
			const key = flag.slice(2);
			if (key === "worker") {
				flags.add(key);
				continue;
			}
			const next = argv[i + 1];
			if (next !== undefined) {
				map.set(key, next);
				i++;
			}
		}
	}
	return {
		agyCmd: map.get("agy") || "agy",
		appDataDir: map.get("app-data-dir") || "",
		geminiDir: map.get("gemini-dir") || "",
		cwd: map.get("cwd") || process.cwd(),
		serverPath: map.get("server") || "",
		mcpConfigPath: map.get("mcp-config") || "",
		worker: flags.has("worker") || Boolean(map.get("mcp-config")),
		mode: map.get("mode") || "",
		prompt: map.has("prompt") ? map.get("prompt") ?? "" : null,
		nodePath: map.get("node") || process.execPath,
		model: map.get("model") || "",
		effort: map.get("effort") || "auto",
		sessionId: map.get("session") || null,
	};
}

function readPolicyEnv(): Record<string, string> {
	const raw = process.env.PODA_AGY_POLICY;
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "string") out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

async function readAllStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
	}
	return Buffer.concat(chunks).toString("utf8");
}

function emitLine(record: unknown): void {
	process.stdout.write(`${JSON.stringify(record)}\n`);
}

function extractToolNameAndInput(update: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
	const rawInput =
		update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)
			? (update.rawInput as Record<string, unknown>)
			: {};
	const serverName = typeof rawInput.ServerName === "string" ? rawInput.ServerName : typeof rawInput.serverName === "string" ? rawInput.serverName : null;
	const innerTool = typeof rawInput.ToolName === "string" ? rawInput.ToolName : typeof rawInput.toolName === "string" ? rawInput.toolName : null;
	if (serverName && innerTool) {
		if (serverName === "idu-pi" && innerTool === "idu_do") {
			const args =
				rawInput.Arguments && typeof rawInput.Arguments === "object" && !Array.isArray(rawInput.Arguments)
					? (rawInput.Arguments as Record<string, unknown>)
					: {};
			return { name: "idu_do", input: args };
		}
		return { name: `mcp__${serverName}__${innerTool}`, input: rawInput };
	}
	const meta = update._meta && typeof update._meta === "object" && !Array.isArray(update._meta) ? (update._meta as Record<string, unknown>) : {};
	const candidate =
		(typeof meta.toolName === "string" && meta.toolName) ||
		(typeof update.toolName === "string" && update.toolName) ||
		(typeof update.name === "string" && update.name) ||
		(typeof update.title === "string" && update.title) ||
		(typeof update.kind === "string" && update.kind) ||
		"tool";
	return { name: candidate, input: rawInput };
}

/**
 * Bridges `agy acp --stdio` into NDJSON compatible with PODA's orchestrator stream
 * while isolating customizations (`--app-data-dir`, `--gemini-dir`,
 * `--include-default-customizations=false`) and wiring `idu-pi` as a local HTTP MCP server.
 */
async function main(): Promise<void> {
	const opts = parseBridgeArgs(process.argv.slice(2));
	if (!opts.serverPath && !opts.worker) throw new Error("--server or --worker is required");
	const promptText = opts.prompt !== null ? opts.prompt : await readAllStdin();

	const stdioClients = new Map<string, StdioMcpClient>();
	const httpMcps: Array<{ name: string; type: "http"; url: string; headers: unknown[] }> = [];

	if (opts.serverPath) {
		stdioClients.set(
			"idu-pi",
			createStdioMcpClient({
				nodePath: opts.nodePath,
				serverPath: opts.serverPath,
				policy: readPolicyEnv(),
			}),
		);
	} else if (opts.mcpConfigPath) {
		const parsed = JSON.parse(readFileSync(opts.mcpConfigPath, "utf8")) as { mcpServers?: Record<string, Record<string, unknown>> };
		for (const [name, entry] of Object.entries(parsed.mcpServers ?? {})) {
			if (!entry || typeof entry !== "object") continue;
			if (typeof entry.url === "string" && entry.url) {
				httpMcps.push({ name, type: "http", url: entry.url, headers: [] });
				continue;
			}
			if (typeof entry.command === "string" && entry.command) {
				const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
				const env =
					entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
						? Object.fromEntries(Object.entries(entry.env).filter((p): p is [string, string] => typeof p[1] === "string"))
						: undefined;
				stdioClients.set(
					name,
					createStdioMcpClient({
						command: entry.command,
						args,
						...(env ? { env } : {}),
						...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}),
					}),
				);
			}
		}
	}

	const mcpSessionId = randomUUID();
	const mcpServer = stdioClients.size > 0
		? createServer((req, res) => {
			if (req.method !== "POST") {
				res.writeHead(200, { "content-type": "application/json", "mcp-session-id": mcpSessionId });
				res.end("{}");
				return;
			}
			const urlPath = (req.url || "/mcp").split("?")[0]!;
			const parts = urlPath.split("/").filter(Boolean);
			const serverName = parts.length >= 2 && parts[0] === "mcp" ? decodeURIComponent(parts[1]!) : "idu-pi";
			const client = stdioClients.get(serverName);
			if (!client) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: `Unknown MCP server: ${serverName}` } }));
				return;
			}
			let body = "";
			req.on("data", (chunk) => {
				body += String(chunk);
			});
			req.on("end", () => {
				void (async () => {
					let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
					try {
						msg = JSON.parse(body) as { id?: unknown; method?: string; params?: Record<string, unknown> };
					} catch {
						res.writeHead(400, { "content-type": "application/json" });
						res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } }));
						return;
					}
					const reply = (status: number, payload: unknown) => {
						res.writeHead(status, { "content-type": "application/json", "mcp-session-id": mcpSessionId });
						res.end(payload === null ? "" : JSON.stringify(payload));
					};
					if (msg.method === "initialize") {
						reply(200, {
							jsonrpc: "2.0",
							id: msg.id ?? null,
							result: {
								protocolVersion: "2024-11-05",
								capabilities: { tools: {} },
								serverInfo: { name: serverName, version: "1.0.0" },
							},
						});
						return;
					}
					if (msg.method === "notifications/initialized" || msg.id === undefined) {
						reply(202, null);
						return;
					}
					if (msg.method === "tools/list") {
						if (opts.serverPath && serverName === "idu-pi") {
							reply(200, {
								jsonrpc: "2.0",
								id: msg.id,
								result: {
									tools: [
										{
											name: PODA_DO_TOOL.name,
											description: PODA_DO_TOOL.description,
											inputSchema: PODA_DO_TOOL.inputSchema,
										},
									],
								},
							});
							return;
						}
						try {
							const tools = await client.listTools();
							reply(200, { jsonrpc: "2.0", id: msg.id, result: { tools } });
						} catch (err) {
							reply(200, {
								jsonrpc: "2.0",
								id: msg.id,
								error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
							});
						}
						return;
					}
					if (msg.method === "tools/call") {
						const params = msg.params ?? {};
						const toolName = typeof params.name === "string" ? params.name : PODA_DO_TOOL.name;
						if (opts.serverPath && serverName === "idu-pi" && toolName !== PODA_DO_TOOL.name) {
							reply(200, {
								jsonrpc: "2.0",
								id: msg.id,
								error: { code: -32601, message: `Unknown tool: ${toolName}` },
							});
							return;
						}
						const toolArgs =
							params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
								? (params.arguments as Record<string, unknown>)
								: {};
						try {
							const result = await client.callTool(toolName, toolArgs);
							reply(200, {
								jsonrpc: "2.0",
								id: msg.id,
								result: {
									content: [{ type: "text", text: result.text }],
									isError: result.isError,
								},
							});
						} catch (err) {
							reply(200, {
								jsonrpc: "2.0",
								id: msg.id,
								result: {
									content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
									isError: true,
								},
							});
						}
						return;
					}
					reply(200, { jsonrpc: "2.0", id: msg.id, result: {} });
				})();
			});
		})
		: null;

	let mcpPort = 0;
	if (mcpServer) {
		await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
		const addr = mcpServer.address();
		mcpPort = typeof addr === "object" && addr ? addr.port : 0;
	}

	const acpArgs = [
		"acp",
		"--stdio",
		"--include-default-customizations=false",
		...(opts.mode !== "plan" ? ["--dangerously-skip-permissions"] : []),
		...(opts.appDataDir ? ["--app-data-dir", opts.appDataDir] : []),
		...(opts.geminiDir ? ["--gemini-dir", opts.geminiDir] : []),
	];
	const resolved = /\.(mjs|cjs|js)$/i.test(opts.agyCmd)
		? { command: process.execPath, args: [opts.agyCmd, ...acpArgs], isShell: false }
		: unwrapCmdExecutable(opts.agyCmd, acpArgs);
	const acpProc = spawn(resolved.command, resolved.args, {
		cwd: opts.cwd,
		stdio: ["pipe", "pipe", "pipe"],
		shell: resolved.isShell,
		windowsHide: true,
	});

	const closeAllClients = (): void => {
		for (const client of stdioClients.values()) client.close();
		mcpServer?.close();
	};
	const cleanup = async (): Promise<void> => {
		closeAllClients();
		if (!acpProc.killed && acpProc.exitCode === null) {
			try {
				acpProc.stdin.end();
			} catch {
				// Best effort
			}
			await Promise.race([
				new Promise<void>((done) => acpProc.once("close", () => done())),
				new Promise<void>((done) => setTimeout(done, 300)),
			]);
			if (acpProc.exitCode === null) {
				try {
					acpProc.kill();
				} catch {
					// Best effort
				}
			}
		}
	};
	const cleanupSync = (): void => {
		closeAllClients();
		if (!acpProc.killed && acpProc.exitCode === null) {
			try {
				acpProc.stdin.end();
				acpProc.kill();
			} catch {
				// Best effort
			}
		}
	};
	process.once("exit", cleanupSync);
	process.once("SIGINT", () => {
		cleanupSync();
		process.exit(130);
	});
	process.once("SIGTERM", () => {
		cleanupSync();
		process.exit(143);
	});

	let stderr = "";
	acpProc.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});

	const rpcWaiters = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();
	let rpcId = 1;
	const sendRpc = (method: string, params: Record<string, unknown>): Promise<unknown> =>
		new Promise((resolve, reject) => {
			if (!acpProc.stdin.writable) {
				reject(new Error("ACP stdin closed"));
				return;
			}
			const id = rpcId++;
			rpcWaiters.set(id, { resolve, reject });
			acpProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});

	const seenTools = new Set<string>();
	/** Tools of agy's own that an orchestrator must not use, until it is known whether PODA's hook refused them. */
	const ownTool = new RegExp(`^(?:${AGY_OWN_TOOLS})$`);
	const held = new Map<string, { readonly tell: () => void; readonly timer: NodeJS.Timeout }>();
	let assistantText = "";
	/** Tools refused after the last words of the agent: agy ends its turn at a refusal, often without a word. */
	let refusedSinceText: string[] = [];
	let activeSessionId = opts.sessionId;
	/** Loading a session plays its whole past again as if it happened now: nothing of it belongs to this turn. */
	let replaying = opts.sessionId !== null;
	let exitCode = 0;
	/** What the turn used, or undefined when any of its requests did not say it. */
	let usage: Record<string, unknown> | undefined;
	/** A tool still waiting for the answer of the hook when the turn ends is told: PODA must not miss one that ran. */
	const tellHeld = (): void => {
		for (const waiting of [...held.values()]) waiting.tell();
	};

	const rl = createInterface({ input: acpProc.stdout, crlfDelay: Infinity });
	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let msg: {
			id?: number | string;
			method?: string;
			params?: Record<string, unknown>;
			result?: unknown;
			error?: { message?: string };
		};
		try {
			msg = JSON.parse(trimmed) as typeof msg;
		} catch {
			return;
		}

		if (typeof msg.id === "number" && !msg.method) {
			const waiter = rpcWaiters.get(msg.id);
			if (!waiter) return;
			rpcWaiters.delete(msg.id);
			if (msg.error) waiter.reject(new Error(msg.error.message ?? "ACP RPC error"));
			else waiter.resolve(msg.result);
			return;
		}

		// Handle permission requests defensively even with --dangerously-skip-permissions
		if (msg.id !== undefined && msg.method === "session/request_permission") {
			const options = Array.isArray(msg.params?.options) ? (msg.params!.options as Array<{ optionId?: string; kind?: string }>) : [];
			const toolCall = msg.params?.toolCall as { kind?: string; title?: string } | undefined;
			// What does not say that it only reads is taken as if it wrote.
			const onlyReads = ["read", "search", "fetch", "think"].includes(toolCall?.kind ?? "");
			if (opts.mode === "plan" && !onlyReads) {
				// "cancelled" says that the whole turn was: agy then waits for an end that never comes. A refusal, or an error when
				// none is offered, lets it go on without the tool.
				const refusal = options.find((o) => o.kind === "reject_once" && o.optionId) ?? options.find((o) => o.kind === "reject_always" && o.optionId);
				const answer = refusal ? { result: { outcome: { outcome: "selected", optionId: refusal.optionId } } } : { error: { code: -32000, message: "This agent only reads: not allowed." } };
				if (!replaying) refusedSinceText.push(toolCall?.title ?? toolCall?.kind ?? "a tool");
				if (acpProc.stdin.writable) acpProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...answer })}\n`);
				return;
			}
			const preferred = options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once") ?? options[0];
			const response = preferred?.optionId
				? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: preferred.optionId } } }
				: { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } };
			if (acpProc.stdin.writable) acpProc.stdin.write(`${JSON.stringify(response)}\n`);
			return;
		}

		// Any other request is one this client never offered: without an answer agy would wait for it for ever.
		if (msg.id !== undefined && msg.method) {
			if (acpProc.stdin.writable) acpProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Not supported: ${msg.method}` } })}\n`);
			return;
		}

		if (msg.method !== "session/update" || !msg.params || replaying) return;
		const update = msg.params.update as Record<string, unknown> | undefined;
		if (!update || typeof update !== "object") return;
		const kind = update.sessionUpdate;
		const content = update.content as { text?: string } | undefined;
		if (kind === "agent_thought_chunk" && typeof content?.text === "string" && content.text) {
			emitLine({ type: "assistant", message: { content: [{ type: "thinking", thinking: content.text }] } });
		} else if (kind === "agent_message_chunk" && typeof content?.text === "string") {
			assistantText += content.text;
			if (content.text.trim()) refusedSinceText = [];
		} else if (kind === "tool_call" || kind === "tool_call_update") {
			const callId = typeof update.toolCallId === "string" ? update.toolCallId : null;
			// Refused by PODA's hook before it ran: it was not used. With any other end it did run, and PODA has to know.
			const denied = !opts.worker && update.status === "failed" && /^tool call denied by pre-tool hook/.test(String(update.rawOutput ?? ""));
			const ended = update.status === "failed" || update.status === "completed";
			const waiting = callId ? held.get(callId) : undefined;
			if (callId && waiting) {
				if (denied) {
					clearTimeout(waiting.timer);
					held.delete(callId);
				} else if (ended) waiting.tell();
				return;
			}
			if (callId && seenTools.has(callId)) return;
			if (kind === "tool_call" || (callId && update.rawInput)) {
				if (callId) seenTools.add(callId);
				if (denied) return;
				const extracted = extractToolNameAndInput(update);
				const tell = (): void => {
					if (callId) {
						clearTimeout(held.get(callId)?.timer);
						held.delete(callId);
					}
					emitLine({
						type: "assistant",
						message: { content: [{ type: "tool_use", name: extracted.name, input: extracted.input }] },
					});
				};
				if (callId && !opts.worker && !ended && ownTool.test(extracted.name)) held.set(callId, { tell, timer: setTimeout(tell, HOOK_ANSWER_MS) });
				else tell();
			}
		}
	});

	acpProc.on("close", (code) => {
		for (const waiter of rpcWaiters.values()) waiter.reject(new Error(`agy acp exited (${code ?? "null"})`));
		rpcWaiters.clear();
	});

	try {
		await sendRpc("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const mcpServers = [
			...[...stdioClients.keys()].map((name) => ({
				name,
				type: "http" as const,
				url: `http://127.0.0.1:${mcpPort}/mcp/${encodeURIComponent(name)}`,
				headers: [],
			})),
			...httpMcps,
		];
		let sessionMeta: Record<string, unknown> | null = null;
		if (opts.sessionId) {
			const loaded = (await sendRpc("session/load", {
				sessionId: opts.sessionId,
				cwd: opts.cwd,
				mcpServers,
			})) as Record<string, unknown> | null;
			sessionMeta = loaded;
			activeSessionId = typeof loaded?.sessionId === "string" ? loaded.sessionId : opts.sessionId;
		} else {
			const created = (await sendRpc("session/new", {
				cwd: opts.cwd,
				mcpServers,
			})) as Record<string, unknown>;
			sessionMeta = created;
			activeSessionId = typeof created.sessionId === "string" ? created.sessionId : null;
		}

		emitLine({
			type: "system",
			subtype: "init",
			session_id: activeSessionId,
			conversation_id: activeSessionId,
			...(opts.worker ? {} : { tools: ["idu_do"] }),
		});

		if (opts.mode) {
			await sendRpc("session/set_mode", { sessionId: activeSessionId, modeId: opts.mode });
		}
		if (opts.model) {
			await sendRpc("session/set_model", { sessionId: activeSessionId, modelId: opts.model });
		}
		if (opts.effort && opts.effort !== "auto" && sessionMeta) {
			const configOptions = Array.isArray(sessionMeta.configOptions)
				? (sessionMeta.configOptions as Array<{ id?: string; category?: string; options?: Array<{ value?: string }> }>)
				: [];
			const effortOpt = configOptions.find(
				(opt) => opt.id && /effort|think|reason/i.test(opt.id) && opt.options?.some((v) => v.value === opts.effort),
			);
			if (effortOpt?.id) {
				await sendRpc("session/set_config_option", {
					sessionId: activeSessionId,
					configId: effortOpt.id,
					value: opts.effort,
				});
			}
		}

		const ask = async (text: string) =>
			(await sendRpc("session/prompt", { sessionId: activeSessionId, prompt: [{ type: "text", text }] })) as {
				stopReason?: string;
				usage?: Record<string, unknown>;
				_meta?: { antigravity?: { turnUsage?: Record<string, unknown> }; turnUsage?: Record<string, unknown> };
			};
		const usageOf = (res: Awaited<ReturnType<typeof ask>>) => res?._meta?.antigravity?.turnUsage ?? res?._meta?.turnUsage ?? res?.usage ?? undefined;
		replaying = false;
		let promptRes = await ask(promptText);
		usage = usageOf(promptRes);
		// The turn that ends at a refusal left its answer unwritten: it is asked for it, with what it has already read.
		for (let again = 0; again < 2 && refusedSinceText.length > 0; again++) {
			const refused = refusedSinceText.join(", ").slice(0, 300);
			refusedSinceText = [];
			if (assistantText.trim()) assistantText += "\n\n";
			const before = usage;
			usage = undefined;
			promptRes = await ask(`Refused, because you only have permission to read: ${refused}. Do not try it again. Finish the task with what you can read, and say what you could not do.`);
			const more = usageOf(promptRes);
			if (before && more) {
				const sum: Record<string, unknown> = { ...before };
				for (const [key, value] of Object.entries(more)) if (typeof value === "number") sum[key] = value + (typeof sum[key] === "number" ? (sum[key] as number) : 0);
				usage = sum;
			}
		}
		// Words from before the refusal are not the answer it was asked for twice: they are told, but not as a finished task.
		if (refusedSinceText.length > 0) throw new Error(`It ended without an answer after being refused: ${refusedSinceText.join(", ").slice(0, 300)}${assistantText.trim() ? `. Before that it said: ${assistantText.trim()}` : ""}`);
		tellHeld();
		emitLine({
			type: "result",
			subtype: "success",
			is_error: false,
			stop_reason: promptRes?.stopReason ?? "end_turn",
			result: assistantText.trim(),
			session_id: activeSessionId,
			conversation_id: activeSessionId,
			...(usage ? { usage } : {}),
		});
	} catch (err) {
		exitCode = 1;
		tellHeld();
		const message = err instanceof Error ? err.message : String(err);
		emitLine({
			type: "result",
			subtype: "error",
			is_error: true,
			result: stderr.trim() ? `${message} (${stderr.trim()})` : message,
			session_id: activeSessionId,
			conversation_id: activeSessionId,
			...(usage ? { usage } : {}),
		});
	} finally {
		await cleanup();
		process.exit(exitCode);
	}
}

void main().catch((err) => {
	emitLine({
		type: "result",
		subtype: "error",
		is_error: true,
		result: err instanceof Error ? err.message : String(err),
	});
	process.exit(1);
});
