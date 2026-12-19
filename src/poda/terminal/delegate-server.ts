/**
 * PODA terminal — the one tool of the orchestrator: `idu_do`.
 *
 * A small MCP server over standard input and output. The orchestrator says what it needs and who should do it; this runs that agent of the
 * idu-pi fleet, waits for it, and gives back only its answer and what it cost. Nothing else of idu-pi is exposed.
 */
import { pathToFileURL } from "node:url";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { PodaLineBuffer } from "./process-kill.js";
import { idupiAgentPort, type PodaAgentCall, type PodaAgentInfo, type PodaAgentPort, resolvePodaAgent } from "./agents.js";

export const PODA_DO_TOOL = Object.freeze({
	name: "idu_do",
	description:
		"Delegate work to an agent of the fleet and get its answer. `need`: the whole task, because the agent sees nothing else. `agent`: a slot (work-1), a role (work, audit, explore, design, arch, consult) or a CLI. Without `agent` it lists the agents.",
	inputSchema: {
		type: "object",
		properties: {
			need: { type: "string", description: "What the agent has to do, complete." },
			agent: { type: "string", description: "Slot, role or CLI." },
			files: { type: "array", items: { type: "string" }, description: "Files the agent should read." },
		},
	},
});

const MAX_NEED_CHARS = 100_000;
const MAX_FILES = 20;
const MAX_PATH_CHARS = 500;
/** What one turn of the orchestrator may start. Each delegation spends the account of an agent. */
const MAX_AT_ONCE = 4;
const MAX_PER_TURN = 12;
/** An answer is cut here: the rest would only fill the context of the orchestrator. */
const MAX_REPLY_CHARS = 60_000;
const MAX_INPUT_CHARS = 2_000_000;

export interface DelegateToolOptions {
	readonly port: PodaAgentPort;
	readonly workingDir: string;
	/** Specialists start with a clean capsule. */
	readonly clean: boolean;
	/** Calls that are running, so that they can be stopped when the orchestrator goes away. */
	readonly active?: Set<PodaAgentCall>;
	/** The orchestrator may delegate to agents that write in the folder. The user gives this, the model cannot. */
	readonly allowWrite?: boolean;
	/** Written in every run started here, so the screen knows which are its own. */
	readonly parent?: string;
	/** `critico`: a delegation goes to the paid fleet, whatever it says. */
	readonly floor?: "normal" | "critico";
	/** Delegations started so far by this server: it lives for one turn. */
	readonly started?: { count: number };
}

export interface DelegateToolResult {
	readonly content: readonly { readonly type: "text"; readonly text: string }[];
	readonly isError?: boolean;
}

/** Whatever the tool says is cut: the orchestrator pays for every character in its context. */
const text = (value: string, isError = false): DelegateToolResult => ({ content: [{ type: "text", text: value.length > MAX_REPLY_CHARS ? `${value.slice(0, MAX_REPLY_CHARS)}\n\n[cut: ${value.length - MAX_REPLY_CHARS} characters more]` : value }], ...(isError ? { isError: true } : {}) });

function agentTable(agents: readonly PodaAgentInfo[], allowWrite: boolean): string {
	return [
		"Agents (slot, CLI, model, what it can do):",
		...agents.map((agent) => `${agent.slot.padEnd(11)} ${agent.harness.padEnd(12)} ${agent.model}${agent.effort ? ` · ${agent.effort}` : ""} · ${agent.canWrite ? (allowWrite ? "writes" : "writes: not allowed now") : "reads"}`),
		"A role alone (work, audit, explore, design, arch, consult) picks its first slot.",
		...(allowWrite ? [] : ["The user has not allowed agents that write in the folder: only the ones that read can be used."]),
	].join("\n");
}

/** A file the agent may be told to read: inside the folder of the project, links followed. */
export function containedPath(workingDir: string, file: string): string | null {
	if (file.length > MAX_PATH_CHARS || /[\x00-\x1f\x7f]/.test(file)) return null;
	const base = resolve(workingDir);
	const target = resolve(base, file);
	const inside = (root: string, path: string): boolean => {
		const from = relative(root, path);
		return from === "" || (!from.startsWith("..") && !isAbsolute(from));
	};
	if (!inside(base, target)) return null;
	// A folder that is not there has no links to follow: the lexical check was all there is.
	if (!existsSync(base)) return target;
	try {
		// The part that exists decides: a file that is not there yet, under a link that leaves the project, is outside it.
		let existing = target;
		while (!existsSync(existing)) {
			const parent = dirname(existing);
			if (parent === existing) return null;
			existing = parent;
		}
		if (!inside(realpathSync(base), realpathSync(existing))) return null;
	} catch {
		return null;
	}
	return target;
}

/** Runs one call of the tool. Never throws. */
export async function callDelegateTool(args: unknown, options: DelegateToolOptions): Promise<DelegateToolResult> {
	const input = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
	let agents: readonly PodaAgentInfo[];
	try {
		agents = options.port.list(options.workingDir);
	} catch (err) {
		return text(`Could not read the fleet: ${err instanceof Error ? err.message : String(err)}`, true);
	}
	const allowWrite = options.allowWrite === true;
	const agentRef = typeof input.agent === "string" ? input.agent.trim() : "";
	if (!agentRef) return text(agentTable(agents, allowWrite));
	const need = typeof input.need === "string" ? input.need.trim() : "";
	if (!need) return text("`need` is required: say what the agent has to do.", true);
	if (need.length > MAX_NEED_CHARS) return text(`\`need\` is too long (${MAX_NEED_CHARS} characters at most).`, true);
	if (input.files !== undefined && !Array.isArray(input.files)) return text(`\`files\` must be a list of up to ${MAX_FILES} paths.`, true);
	const files: unknown[] = Array.isArray(input.files) ? input.files : [];
	if (files.length > MAX_FILES || files.some((file) => typeof file !== "string" || !file.trim())) return text(`\`files\` must be up to ${MAX_FILES} paths.`, true);
	const inside = (files as string[]).map((file) => containedPath(options.workingDir, file));
	if (inside.some((path) => path === null)) return text("`files` must be inside the folder of the project.", true);
	const found = resolvePodaAgent(agentRef, agents, allowWrite);
	if ("error" in found) return text(`${found.error}\n\n${agentTable(agents, allowWrite)}`, true);
	// The orchestrator is a model: what it may do is what the user allowed, not what it asks for. The profile that counts is the one that
	// will really run: idu-pi may send this task to another fleet, where the same slot can write.
	let canWrite = found.agent.canWrite;
	const floorFleet = options.floor === "critico" ? "critico" : undefined;
	const final = options.port.resolveProfile?.({ slot: found.agent.slot, task: need, files: inside as string[], ...(floorFleet ? { fleet: floorFleet } : {}), workingDir: options.workingDir });
	if (final) {
		if ("error" in final) return text(final.error, true);
		canWrite = final.canWrite;
	}
	if (canWrite && !allowWrite) return text(`${found.agent.slot} writes in the folder and the user has not allowed that. Use an agent that reads, or ask the user to allow it.\n\n${agentTable(agents, allowWrite)}`, true);
	const started = options.started ?? { count: 0 };
	if ((options.active?.size ?? 0) >= MAX_AT_ONCE) return text(`Too many delegations at once (${MAX_AT_ONCE}). Wait for one to finish.`, true);
	if (started.count >= MAX_PER_TURN) return text(`This turn already started ${MAX_PER_TURN} delegations. Answer with what you have.`, true);
	started.count += 1;

	const call = options.port.send({
		slot: found.agent.slot,
		text: need,
		sessionId: null,
		clean: options.clean,
		workingDir: options.workingDir,
		contextFiles: inside as string[],
		onProgress: () => {},
		...(options.parent ? { parent: options.parent } : {}),
		...(options.floor === "critico" ? { fleet: "critico" } : {}),
	});
	options.active?.add(call);
	try {
		const reply = await call.done;
		const tokens = reply.tokens ? ` · ${reply.tokens.input ?? "?"} tokens in, ${reply.tokens.output ?? "?"} out` : "";
		const head = `${found.agent.slot} (${reply.harness || found.agent.harness} · ${reply.model || found.agent.model}) · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}`;
		return text(`${head}\n\n${reply.text}`, !reply.ok);
	} catch (err) {
		return text(err instanceof Error ? err.message : String(err), true);
	} finally {
		options.active?.delete(call);
	}
}

interface Request {
	readonly id?: string | number | null;
	readonly method?: unknown;
	readonly params?: Record<string, unknown>;
}

/** The loop of the server: one JSON object a line, in and out. Resolves when the input ends. */
export function runDelegateServer(io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream; readonly options: DelegateToolOptions }): Promise<void> {
	const active = new Set<PodaAgentCall>();
	const options: DelegateToolOptions = { ...io.options, active, started: { count: 0 } };
	const send = (message: object): void => void io.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	const pending = new Set<Promise<void>>();
	const handle = async (request: Request): Promise<void> => {
		const reply = (result: unknown): void => (request.id !== undefined ? send({ id: request.id, result }) : undefined);
		switch (request.method) {
			case "initialize":
				return reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "idu-pi", version: "poda-terminal" } });
			case "ping":
				return reply({});
			case "tools/list":
				return reply({ tools: [PODA_DO_TOOL] });
			case "tools/call": {
				const name = request.params?.name;
				if (name !== PODA_DO_TOOL.name) return reply(text(`Unknown tool: ${String(name)}`, true));
				return reply(await callDelegateTool(request.params?.arguments, options));
			}
			default:
				if (typeof request.method === "string" && request.method.startsWith("notifications/")) return;
				if (request.id !== undefined) send({ id: request.id, error: { code: -32601, message: `Method not found: ${String(request.method)}` } });
		}
	};
	return new Promise((finish) => {
		// A line is long when it is long, wherever the chunks end.
		const lines = new PodaLineBuffer(MAX_INPUT_CHARS);
		io.input.setEncoding?.("utf8");
		io.input.on("data", (chunk: string | Buffer) => {
			const { lines: complete, overflow } = lines.push(chunk.toString());
			for (const raw of complete) {
				const line = raw.trim();
				if (!line) continue;
				let request: Request | null = null;
				try {
					request = JSON.parse(line) as Request | null;
				} catch {
					send({ id: null, error: { code: -32700, message: "Parse error" } });
				}
				if (!request || typeof request !== "object" || Array.isArray(request)) continue;
				// Several delegations may run at once: a long one does not hold the others.
				const running: Promise<void> = handle(request).catch(() => undefined).finally(() => pending.delete(running));
				pending.add(running);
			}
			if (overflow) send({ id: null, error: { code: -32600, message: "Request too large" } });
		});
		io.input.on("end", () => {
			// The orchestrator is gone: what it started does not keep spending.
			for (const call of active) call.cancel();
			void Promise.all(pending).then(() => finish());
		});
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const workingDir = process.env.PODA_DO_CWD || process.cwd();
	const parent = `poda-terminal:${process.env.PODA_TERMINAL_ID ?? "unknown"}:${process.env.PODA_TURN_ID ?? "unknown"}`;
	void runDelegateServer({
		input: process.stdin,
		output: process.stdout,
		options: { port: idupiAgentPort(), workingDir, clean: process.env.PODA_DO_CLEAN !== "0", allowWrite: process.env.PODA_DO_WRITE === "1", parent, floor: process.env.PODA_DO_FLOOR === "critico" ? "critico" : "normal" },
	}).then(() => process.exit(0));
}
