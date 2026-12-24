/**
 * A model provider that is not one: a server on 127.0.0.1 that answers fixed text, a fixed tool call and fixed token counts.
 *
 * It lets an installed CLI be tried whole (its flags, its stream, its counts, its sessions) without an account, a key or a model call.
 * It speaks the three protocols the CLIs use: OpenAI chat completions, OpenAI responses and Anthropic messages.
 */
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";

/** What each answer says it spent. `output` includes `reasoning`. */
export interface FakeUsage {
	readonly newInput: number;
	readonly cacheRead: number;
	readonly output: number;
	readonly reasoning: number;
}

export type FakeAnswer =
	| { readonly kind: "text"; readonly text: string; readonly usage: FakeUsage }
	/** Calls the first tool offered whose name matches; its arguments are filled from the tool's own schema. */
	| { readonly kind: "tool"; readonly tools: readonly RegExp[]; readonly file: string; /** Writes this text in the file instead of reading it. */ readonly write?: string; /** Codex code mode: call apply_patch with this patch instead of the shell. */ readonly patch?: { readonly path: string; readonly text: string }; readonly usage: FakeUsage }
	/** Never answers: to see whether the CLI can be stopped. */
	| { readonly kind: "hang" };

export interface FakeRequest {
	readonly protocol: "chat" | "responses" | "messages";
	readonly headers: IncomingHttpHeaders;
	readonly body: string;
	readonly toolNames: readonly string[];
	/** What was answered; null for a helper request, one that offers no tools (a title, a summary). */
	readonly answer: FakeAnswer | null;
	/** The tool that was called in the answer, if any. */
	readonly called: string | null;
}

export interface FakeProvider {
	readonly url: string;
	readonly requests: FakeRequest[];
	/** Answers of the next main requests, in order; the last one is repeated. */
	script(answers: readonly FakeAnswer[]): void;
	close(): Promise<void>;
}

interface OfferedTool {
	readonly name: string;
	readonly schema: Record<string, unknown>;
	/** A freeform custom tool (`exec`), called with source text instead of JSON arguments. */
	readonly custom?: boolean;
}

const HELPER_USAGE: FakeUsage = { newInput: 1, cacheRead: 0, output: 1, reasoning: 0 };

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

function collectTools(raw: unknown, prefix: string, out: OfferedTool[]): void {
	if (!Array.isArray(raw)) return;
	for (const entry of raw) {
		const tool = record(entry);
		if (tool.type === "namespace" && Array.isArray(tool.tools)) {
			collectTools(tool.tools, typeof tool.name === "string" && tool.name !== "functions" ? `${tool.name}__` : prefix, out);
			continue;
		}
		const inner = tool.function ? record(tool.function) : tool;
		if (typeof inner.name !== "string" || out.some((item) => item.name === `${prefix}${inner.name}`)) continue;
		out.push({ name: `${prefix}${inner.name}`, schema: record(inner.parameters ?? inner.input_schema), ...(tool.type === "custom" ? { custom: true } : {}) });
	}
}

function offeredTools(body: Record<string, unknown>): OfferedTool[] {
	const out: OfferedTool[] = [];
	collectTools(body.tools, "", out);
	// Codex sends its tools as additional_tools items inside input (a deferred namespace, and code-mode's custom exec).
	if (Array.isArray(body.input)) {
		for (const raw of body.input) {
			const item = record(raw);
			if (item.type === "additional_tools") collectTools(item.tools, "", out);
		}
	}
	return out;
}

/** JavaScript for Codex's code-mode `exec` tool that runs one shell command and returns its output. */
function execSourceFor(command: string): string {
	return `const r = await tools.exec_command({ cmd: ${JSON.stringify(command)} });\ntext(r.output);`;
}

/** JavaScript for Codex's code-mode `exec` tool that calls its nested apply_patch tool. */
function applyPatchSourceFor(patch: { readonly path: string; readonly text: string }): string {
	const lines = patch.text.split("\n").map((line) => `+${line}`).join("\n");
	const body = `*** Begin Patch\n*** Add File: ${patch.path}\n${lines}\n*** End Patch`;
	return `const r = await tools.apply_patch(${JSON.stringify(body)});\ntext(r);`;
}

function shellCommand(file: string, text?: string): string {
	const windows = process.platform === "win32";
	if (windows) {
		const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;
		return text !== undefined
			? `Set-Content -LiteralPath ${quote(file)} -Value ${quote(text)} -NoNewline -Encoding utf8`
			: `Get-Content -Raw -LiteralPath ${quote(file)}`;
	}
	const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
	return text !== undefined ? `printf '%s' ${quote(text)} > ${quote(file)}` : `cat ${quote(file)}`;
}

/** Arguments that satisfy the tool's schema and make it read `file`, or write `text` in it, whatever this version calls its fields. */
export function toolArguments(schema: Record<string, unknown>, file: string, text?: string): Record<string, unknown> {
	const windows = process.platform === "win32";
	const line = text !== undefined ? `echo ${text}> "${file}"` : windows ? `type "${file}"` : `cat "${file}"`;
	const properties = record(schema.properties);
	const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
	const names = Object.keys(properties);
	const target = names.find((name) => /^(?:cmd|command)$/i.test(name)) ?? names.find((name) => /path|file/i.test(name));
	const out: Record<string, unknown> = {};
	for (const name of names) {
		const type = record(properties[name]).type;
		if (name === target) {
			if (!/^(?:cmd|command)$/i.test(name)) out[name] = file;
			else out[name] = type === "array" ? (windows ? ["powershell.exe", "-NoProfile", "-Command", line] : ["sh", "-c", line]) : line;
		} else if (text !== undefined && /^(?:content|contents|text|file_text)$/i.test(name)) {
			out[name] = text;
		} else if (required.includes(name)) {
			out[name] = type === "number" || type === "integer" ? 1 : type === "boolean" ? false : type === "array" ? [] : type === "object" ? {} : "check";
		}
	}
	return out;
}

function decoded(raw: Buffer, encoding: string | undefined): string {
	if (encoding === "gzip") return gunzipSync(raw).toString("utf8");
	if (encoding === "zstd") return zstdDecompressSync(raw).toString("utf8");
	if (encoding === "br") return brotliDecompressSync(raw).toString("utf8");
	if (encoding === "deflate") return inflateSync(raw).toString("utf8");
	return raw.toString("utf8");
}

async function bodyOf(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return decoded(Buffer.concat(chunks), req.headers["content-encoding"]);
}

interface Reply {
	readonly text: string | null;
	readonly call: { readonly id: string; readonly name: string; readonly args: string; readonly custom?: boolean } | null;
	readonly usage: FakeUsage;
}

type Event = { readonly event?: string; readonly data: unknown };

function send(res: ServerResponse, events: readonly Event[]): void {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	for (const { event, data } of events) res.write(`${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
	res.end();
}

function json(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

function answerChat(res: ServerResponse, reply: Reply, model: string, stream: boolean, id: string): void {
	const { usage } = reply;
	const prompt = usage.newInput + usage.cacheRead;
	const counts = {
		prompt_tokens: prompt,
		completion_tokens: usage.output,
		total_tokens: prompt + usage.output,
		prompt_tokens_details: { cached_tokens: usage.cacheRead },
		completion_tokens_details: { reasoning_tokens: usage.reasoning },
	};
	const calls = reply.call ? [{ index: 0, id: reply.call.id, type: "function", function: { name: reply.call.name, arguments: reply.call.args } }] : undefined;
	const message = { role: "assistant", content: reply.text, ...(calls ? { tool_calls: calls } : {}) };
	const reason = calls ? "tool_calls" : "stop";
	const base = { id, created: 1, model };
	if (!stream) return json(res, 200, { ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: reason }], usage: counts });
	const chunk = { ...base, object: "chat.completion.chunk" };
	send(res, [
		{ data: { ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] } },
		{ data: { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: reason }] } },
		{ data: { ...chunk, choices: [], usage: counts } },
		{ data: "[DONE]" },
	]);
}

function answerResponses(res: ServerResponse, reply: Reply, model: string, stream: boolean, id: string): void {
	const { usage } = reply;
	const input = usage.newInput + usage.cacheRead;
	const custom = reply.call?.custom === true;
	const item = reply.call
		? custom
			? { type: "custom_tool_call", id: `ctc_${id}`, call_id: reply.call.id, name: reply.call.name, input: reply.call.args, status: "completed" }
			: { type: "function_call", id: `fc_${id}`, call_id: reply.call.id, name: reply.call.name, arguments: reply.call.args, status: "completed" }
		: { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text ?? "", annotations: [] }] };
	const response = { id, object: "response", created_at: 1, model, status: "in_progress", output: [] as unknown[] };
	const completed = {
		...response,
		status: "completed",
		output: [item],
		usage: { input_tokens: input, input_tokens_details: { cached_tokens: usage.cacheRead }, output_tokens: usage.output, output_tokens_details: { reasoning_tokens: usage.reasoning }, total_tokens: input + usage.output },
	};
	if (!stream) return json(res, 200, completed);
	const typed = (type: string, rest: Record<string, unknown>): Event => ({ event: type, data: { type, ...rest } });
	const added = reply.call ? (custom ? { ...item, input: "", status: "in_progress" } : { ...item, arguments: "" }) : { ...item, content: [] };
	send(res, [
		typed("response.created", { response }),
		typed("response.output_item.added", { output_index: 0, item: added }),
		...(reply.call ? [] : [typed("response.output_text.delta", { item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: reply.text ?? "" })]),
		...(reply.call && custom ? [typed("response.custom_tool_call_input.delta", { item_id: `ctc_${id}`, output_index: 0, delta: reply.call.args })] : []),
		typed("response.output_item.done", { output_index: 0, item }),
		typed("response.completed", { response: completed }),
	]);
}

function answerMessages(res: ServerResponse, reply: Reply, model: string, stream: boolean, id: string): void {
	const { usage } = reply;
	const input = { input_tokens: usage.newInput, cache_read_input_tokens: usage.cacheRead, cache_creation_input_tokens: 0 };
	const block = reply.call ? { type: "tool_use", id: reply.call.id, name: reply.call.name, input: JSON.parse(reply.call.args) as unknown } : { type: "text", text: reply.text ?? "" };
	const stop = reply.call ? "tool_use" : "end_turn";
	const message = { id, type: "message", role: "assistant", model, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage: { ...input, output_tokens: 1 } };
	if (!stream) return json(res, 200, { ...message, content: [block], stop_reason: stop, usage: { ...input, output_tokens: usage.output } });
	const typed = (type: string, rest: Record<string, unknown> = {}): Event => ({ event: type, data: { type, ...rest } });
	send(res, [
		typed("message_start", { message }),
		typed("content_block_start", { index: 0, content_block: reply.call ? { ...block, input: {} } : { type: "text", text: "" } }),
		typed("content_block_delta", { index: 0, delta: reply.call ? { type: "input_json_delta", partial_json: reply.call.args } : { type: "text_delta", text: reply.text ?? "" } }),
		typed("content_block_stop", { index: 0 }),
		typed("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { ...input, output_tokens: usage.output } }),
		typed("message_stop"),
	]);
}

export async function startFakeProvider(): Promise<FakeProvider> {
	const requests: FakeRequest[] = [];
	let answers: readonly FakeAnswer[] = [];
	let next = 0;
	let serial = 0;

	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const path = (req.url ?? "").split("?")[0]!.replace(/\/+$/, "");
		if (req.method === "GET" && path.endsWith("/models")) return json(res, 200, { object: "list", data: [{ id: "check", object: "model" }] });
		if (req.method === "POST" && path.endsWith("/count_tokens")) return json(res, 200, { input_tokens: 100 });
		const protocol = path.endsWith("/chat/completions") ? "chat" : path.endsWith("/responses") ? "responses" : path.endsWith("/messages") ? "messages" : null;
		if (req.method !== "POST" || !protocol) return json(res, 404, { error: { message: "not here" } });

		const raw = await bodyOf(req);
		const body = record(JSON.parse(raw));
		const tools = offeredTools(body);
		const answer = tools.length === 0 ? null : (answers[Math.min(next++, answers.length - 1)] ?? null);
		const id = `check_${++serial}`;
		let reply: Reply = { text: "ok", call: null, usage: HELPER_USAGE };
		if (answer?.kind === "text") reply = { text: answer.text, call: null, usage: answer.usage };
		if (answer?.kind === "tool") {
			const tool = answer.tools.map((pattern) => tools.find((candidate) => pattern.test(candidate.name))).find(Boolean);
			const exec = tools.find((candidate) => candidate.custom && candidate.name === "exec");
			if (tool) {
				reply = { text: null, call: { id: `call_${serial}`, name: tool.name, args: JSON.stringify(toolArguments(tool.schema, answer.file, answer.write)) }, usage: answer.usage };
			} else if (exec) {
				// Codex's code mode: the only visible tool is custom exec, whose script calls a nested tool.
				const script = answer.patch ? applyPatchSourceFor(answer.patch) : execSourceFor(shellCommand(answer.file, answer.write));
				reply = { text: null, call: { id: `call_${serial}`, name: exec.name, args: script, custom: true }, usage: answer.usage };
			} else {
				reply = { text: "that tool was not offered", call: null, usage: answer.usage };
			}
		}
		requests.push({ protocol, headers: req.headers, body: raw, toolNames: tools.map((tool) => tool.name), answer, called: reply.call?.name ?? null });
		if (answer?.kind === "hang") return;
		const model = typeof body.model === "string" ? body.model : "check";
		const stream = body.stream === true;
		if (protocol === "chat") answerChat(res, reply, model, stream, id);
		else if (protocol === "responses") answerResponses(res, reply, model, stream, id);
		else answerMessages(res, reply, model, stream, id);
	};

	const server = createServer((req, res) => {
		handle(req, res).catch(() => {
			if (!res.headersSent) json(res, 400, { error: { message: "the request could not be read" } });
			else res.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		requests,
		script: (list) => {
			answers = list;
			next = 0;
		},
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}
