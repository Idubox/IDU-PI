/**
 * PODA terminal — the extension that leaves Pi with one tool, `idu_do`, and checks every request before it leaves.
 *
 * Pi loads it with `-e` while every other extension, skill, template, MCP server and built-in tool is off. It registers `idu_do` in
 * Pi's own process. Then, for each run:
 * - before the run, the options of the prompt must be exactly those of a clean Pi: no prompt of its own, no extra section, guideline,
 *   skill or context file, and `idu_do` as the only tool; and the prompt must be the text that PODA sent;
 * - before each request, its tools must be `idu_do` alone, its one system prompt the one that Pi built for this run, and its messages
 *   only what the run explains: the user's text first, then answers and tool results that Pi itself produced (their text is compared
 *   with what Pi reported), never more than Pi produced.
 * Anything else aborts the run, which Pi honours before the request leaves (measured), and the payload is emptied in case it still does.
 * A record of each request is written to the session, where the host reads it.
 */
import { createHash } from "node:crypto";
import { idupiAgentPort, type PodaAgentCall, type PodaAgentPort } from "./agents.js";
import { callDelegateTool, markAnswerDelivered, namedSlotsFromEnv, PODA_DO_TOOL, podaConversationName, podaDoTool, sourcesFromEnv, stopAllRuns, whenOwnerEnds, type DelegateToolOptions } from "./delegate-server.js";
import { filePodaProjectMemory } from "./project-memory.js";
import { pricedLedger } from "./costs.js";
import { filePodaDelegationLedger } from "./delegations.js";
import { takeUserInbox } from "./user-inbox.js";

export const PODA_INVENTORY_ENTRY = "poda-inventory";
export const PODA_VIOLATION_ENTRY = "poda-violation";

interface PiApi {
	registerTool(definition: Record<string, unknown>): void;
	on(event: string, handler: (event: Record<string, unknown>, ctx: { abort?: () => void }) => unknown): void;
	appendEntry(customType: string, data?: unknown): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** An item of the conversation that declares tools instead of saying something: Pi 1.10 sends them so to the responses API. */
const isToolsItem = (item: unknown): boolean => isRecord(item) && item.type === "additional_tools";

const TOOLS_ITEM_FIELDS = new Set(["type", "role", "tools"]);
const TOOL_FIELDS = new Set(["type", "name", "description", "parameters", "strict"]);

/**
 * The tools of an `additional_tools` item when it has exactly the shape Pi builds: the three fields `type`, `role: "developer"` and
 * `tools`, and tools that are functions with nothing but a function's fields. Null for anything else: an item that also carries a
 * text, or a tool of another kind, could say something to the model that no other check reads.
 */
function toolsOfItem(item: Record<string, unknown>): unknown[] | null {
	if (item.role !== "developer" || Object.keys(item).some((key) => !TOOLS_ITEM_FIELDS.has(key)) || !Array.isArray(item.tools)) return null;
	const wellFormed = item.tools.every((tool) => isRecord(tool) && tool.type === "function" && typeof tool.name === "string" && Object.keys(tool).every((key) => TOOL_FIELDS.has(key)) && (tool.strict === undefined || typeof tool.strict === "boolean"));
	return wellFormed ? item.tools : null;
}

/**
 * Names of the tools of a provider request, whatever its shape: OpenAI functions, Anthropic tools, responses, and the
 * `additional_tools` items that Pi 1.10 puts in the conversation of a responses request. Every place counts: a tool declared in
 * either one reaches the model.
 */
export function payloadToolNames(payload: unknown): string[] {
	return declaredTools(payload).map(toolName);
}

/** Fields of a tool in the shapes providers use: OpenAI chat (`function`), responses, Anthropic (`input_schema`, `cache_control`). */
const ENTRY_FIELDS = new Set(["type", "name", "description", "parameters", "strict", "function", "input_schema", "cache_control"]);
const FUNCTION_FIELDS = new Set(["name", "description", "parameters", "strict"]);

/**
 * The name of a declared tool, or "?" when it cannot be told for sure: a field no provider shape has, two names that differ
 * (one for the check, another for the model), or a `strict` that is not a flag. Anything else in a tool could say something to
 * the model that no check reads.
 */
function toolName(tool: unknown): string {
	if (!isRecord(tool) || Object.keys(tool).some((key) => !ENTRY_FIELDS.has(key))) return "?";
	// A tool of another kind (a search, a computer, a shell of the provider) is not a function, whatever its name.
	if (tool.type !== undefined && tool.type !== "function" && tool.type !== "custom") return "?";
	if (tool.cache_control !== undefined && !plainCacheControl(tool.cache_control)) return "?";
	const fn = tool.function;
	if (fn !== undefined && (!isRecord(fn) || Object.keys(fn).some((key) => !FUNCTION_FIELDS.has(key)) || (fn.strict !== undefined && typeof fn.strict !== "boolean"))) return "?";
	if (tool.strict !== undefined && typeof tool.strict !== "boolean") return "?";
	// One description and one set of parameters: two of them, in two shapes, would let the check read one and the model the other.
	const said = (values: unknown[]): number => values.filter((value) => value !== undefined).length;
	const inner = isRecord(fn) ? fn : {};
	if (said([tool.description, inner.description]) > 1 || said([tool.parameters, tool.input_schema, inner.parameters]) > 1) return "?";
	const names = [tool.name, isRecord(fn) ? fn.name : undefined].filter((name) => name !== undefined);
	if (names.length === 0 || names.some((name) => typeof name !== "string" || name !== names[0])) return "?";
	return names[0] as string;
}

/** The cache mark of an Anthropic tool, and nothing else in it. */
function plainCacheControl(value: unknown): boolean {
	return isRecord(value) && value.type === "ephemeral" && Object.keys(value).every((key) => key === "type" || (key === "ttl" && typeof value.ttl === "string"));
}

/**
 * What a request tells the model of one tool: its description and its parameters, as canonical JSON, or null when the request
 * declares it other than once. The name alone is not enough: the description and the parameters reach the model too, and words
 * put there would be instructions that no other check reads.
 */
export function payloadToolDeclaration(payload: unknown, name: string): string | null {
	const found = declaredTools(payload).filter((tool) => toolName(tool) === name);
	if (found.length !== 1 || !isRecord(found[0])) return null;
	const entry = found[0];
	const fn = isRecord(entry.function) ? entry.function : {};
	return canonicalJson({ description: entry.description ?? fn.description ?? null, parameters: entry.parameters ?? entry.input_schema ?? fn.parameters ?? null });
}

/** JSON with the keys of every object in order: the same declaration written in another order is the same. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

/** Every tool a request declares, in the tools field and in `additional_tools` items. What cannot be read is a tool named "?". */
function declaredTools(payload: unknown): unknown[] {
	if (!isRecord(payload)) return [];
	// Whatever cannot be read counts as a tool that is not idu_do, so the request is refused rather than let through.
	const unknown = { name: "?" };
	const declared: unknown[] = Array.isArray(payload.tools) ? [...payload.tools] : payload.tools === undefined ? [] : [unknown];
	// The older OpenAI field for functions reaches the model too: PODA's requests never carry it.
	if (payload.functions !== undefined) declared.push(unknown);
	let items = 0;
	for (const list of [payload.messages, payload.input]) {
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (!isToolsItem(item) || !isRecord(item)) continue;
			items += 1;
			const tools = toolsOfItem(item);
			// Pi sends one such item: a second one, or one of another shape, is not Pi's.
			if (!tools || items > 1) declared.push(unknown);
			else declared.push(...tools);
		}
	}
	return declared;
}

/** The system prompt of a request, to tell whether something changed it between requests. */
export function payloadSystem(payload: unknown): string {
	if (!isRecord(payload)) return "";
	const first = (list: unknown): unknown => (Array.isArray(list) ? list.filter((message) => isRecord(message) && ["system", "developer"].includes(roleOf(message))) : null);
	return JSON.stringify([payload.system ?? null, payload.instructions ?? null, first(payload.messages), first(payload.input)]);
}

/** The options of the prompt of a clean Pi, as measured: anything else was added by someone. */
export function cleanPromptOptions(options: unknown): string | null {
	if (!isRecord(options)) return "sin opciones del prompt";
	const empty = (value: unknown): boolean => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0) || (isRecord(value) && Object.keys(value).length === 0);
	const selected = options.selectedTools;
	if (!Array.isArray(selected) || selected.length !== 1 || selected[0] !== "idu_do") return `herramientas: ${Array.isArray(selected) ? selected.join(", ") : "?"}`;
	for (const field of ["customPrompt", "forceSystemPrompt", "hiddenTools", "toolSnippets", "toolGuidelines", "promptGuidelines", "appendSystemPrompt", "sections"]) {
		if (!empty(options[field])) return `el prompt trae «${field}»`;
	}
	for (const field of ["skills", "contextFiles"]) {
		if (!Array.isArray(options[field])) return `no sé qué «${field}» lleva`;
		if ((options[field] as unknown[]).length > 0) return `${field}: ${(options[field] as unknown[]).length}`;
	}
	return null;
}

interface Message {
	readonly role: string;
	/** Text of the message, for the checks of the prompt and of where an answer came from. */
	readonly text: string;
	/** Only text: no image, file or other block that the hash of the prompt would not cover. */
	readonly onlyText: boolean;
	/** Only results of tools: what the provider sends back after a tool call. */
	readonly onlyToolResults: boolean;
	readonly raw: string;
	readonly item: Record<string, unknown>;
}

/** The conversation of a request, whatever its shape. Null when the shape is unknown: then nothing can be said and it is refused. */
/**
 * Fields of a request that bring the model context from somewhere this check cannot read: a conversation kept by the provider, a
 * stored prompt, servers of tools, documents, or the conversation and system of other providers. Pi's requests, as its
 * extension sees them, carry none of them: Pi adds `previous_response_id` only after this hook, on a socket it continues.
 */
const OUTSIDE_CONTEXT = ["conversation", "previous_response_id", "prompt", "mcp_servers", "tool_resources", "container", "documents", "attachments", "preamble", "system_prompt", "systemPrompt", "developer_instructions", "contents"];

/** The role of an item of the conversation: its role, or its type when it has no role. The same rule for every check. */
const roleOf = (item: Record<string, unknown>): string => (typeof item.role === "string" ? item.role : typeof item.type === "string" ? item.type : "?");

export function payloadMessages(payload: unknown): Message[] | null {
	if (!isRecord(payload)) return null;
	if (OUTSIDE_CONTEXT.some((field) => payload[field] !== undefined && payload[field] !== null)) return null;
	// Two conversations in one request, or one in a shape that is not a list: one of them would go unchecked.
	if (Array.isArray(payload.messages) && Array.isArray(payload.input)) return null;
	if ((payload.messages !== undefined && !Array.isArray(payload.messages)) || (payload.input !== undefined && !Array.isArray(payload.input))) return null;
	const list = Array.isArray(payload.messages) ? payload.messages : Array.isArray(payload.input) ? payload.input : null;
	if (!list) return null;
	const messages: Message[] = [];
	for (const item of list) {
		if (!isRecord(item)) return null;
		const role = roleOf(item);
		if (role === "system" || role === "developer") continue;
		const content = item.content;
		const blocks = Array.isArray(content) ? content.filter(isRecord) : [];
		const text = textOf(content) || (typeof item.output === "string" ? item.output : "");
		const onlyText = typeof content === "string" || (Array.isArray(content) && onlyTextBlocks(content));
		const onlyToolResults = blocks.length > 0 && blocks.every((block) => block.type === "tool_result");
		messages.push({ role, text, onlyText, onlyToolResults, raw: JSON.stringify(item), item });
	}
	return messages;
}

/** Blocks that are text and nothing else beside it but a cache mark: what a system prompt or PODA's message is made of. */
function onlyTextBlocks(blocks: unknown[]): boolean {
	return blocks.every((block) => isRecord(block) && (block.type === "text" || block.type === "input_text") && typeof block.text === "string" && Object.keys(block).every((key) => key === "type" || key === "text" || (key === "cache_control" && plainCacheControl(block.cache_control))));
}

/** The text of a content, whatever its shape: a string, or blocks of text, of output or of tool results. */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block): string[] => {
			if (!isRecord(block)) return [];
			if (typeof block.text === "string") return [block.text];
			if (typeof block.output === "string") return [block.output];
			if (block.content !== undefined) return [textOf(block.content)];
			return [];
		})
		.join("");
}

/** The system prompt of a request when there is exactly one: null when there is none or more than one. */
export function singleSystem(payload: unknown): string | null {
	if (!isRecord(payload)) return null;
	const found: string[] = [];
	// A system text in a shape this check cannot read whole, or in a field of another provider, is a second one it did not see.
	if (payload.systemInstruction !== undefined || payload.system_instruction !== undefined) return null;
	if (typeof payload.system === "string") found.push(payload.system);
	else if (Array.isArray(payload.system) && onlyTextBlocks(payload.system)) found.push(textOf(payload.system));
	else if (payload.system !== undefined) return null;
	if (typeof payload.instructions === "string") found.push(payload.instructions);
	else if (payload.instructions !== undefined && payload.instructions !== null) return null;
	for (const list of [payload.messages, payload.input]) {
		if (!Array.isArray(list)) continue;
		// Only an item that is exactly Pi's declaration of tools is not a system text: anything else that calls itself one is read.
		for (const message of list) {
			if (!isRecord(message) || (isToolsItem(message) && toolsOfItem(message) !== null)) continue;
			const role = roleOf(message);
			if (role !== "system" && role !== "developer") continue;
			// A system message says its role, perhaps its type, and its text: any other field could say more.
			if (Object.keys(message).some((key) => key !== "role" && key !== "type" && key !== "content")) return null;
			if (typeof message.content !== "string" && !(Array.isArray(message.content) && onlyTextBlocks(message.content))) return null;
			found.push(textOf(message.content));
		}
	}
	return found.length === 1 ? found[0]! : null;
}

/** JSON with sorted keys, so that the same arguments compare equal whatever order they were written in. */
export function canonical(value: unknown): string {
	if (typeof value === "string") {
		try {
			return canonical(JSON.parse(value) as unknown);
		} catch {
			return JSON.stringify(value);
		}
	}
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
	return JSON.stringify(value ?? null);
}

export interface Call {
	readonly id: string;
	readonly name: string;
	readonly args: string;
}

/** What Pi produced in a run, as it reported it: answers with their calls, and the results of those calls. */
export interface Produced {
	answers: { readonly text: string; readonly calls: readonly Call[]; readonly thinking: boolean }[];
	results: { readonly id: string; readonly text: string }[];
	/** Calls of the answers, for providers that send each call as an item of its own. */
	calls: Call[];
	thinking: number;
}

export const emptyProduced = (): Produced => ({ answers: [], results: [], calls: [], thinking: 0 });

/** Records a message that Pi finished: an answer of the model or a result of a tool. */
export function recordProduced(produced: Produced, message: Record<string, unknown>): void {
	const blocks = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
	if (message.role === "assistant") {
		const calls = blocks.filter((block) => block.type === "toolCall").map((block) => ({ id: String(block.id ?? ""), name: String(block.name ?? ""), args: canonical(block.arguments ?? {}) }));
		const thinking = blocks.some((block) => block.type === "thinking");
		produced.answers.push({ text: blocks.filter((block) => block.type === "text").map((block) => String(block.text ?? "")).join(""), calls, thinking });
		produced.calls.push(...calls);
		if (thinking) produced.thinking += 1;
	} else if (message.role === "toolResult") {
		produced.results.push({ id: String(message.toolCallId ?? ""), text: textOf(message.content) });
	}
}

/** The calls of an assistant message of a request, whatever its shape. */
function callsOf(item: Record<string, unknown>): Call[] {
	const calls: Call[] = [];
	if (Array.isArray(item.tool_calls)) {
		for (const call of item.tool_calls.filter(isRecord)) {
			const fn = isRecord(call.function) ? call.function : {};
			calls.push({ id: String(call.id ?? ""), name: String(fn.name ?? ""), args: canonical(fn.arguments ?? {}) });
		}
	}
	if (Array.isArray(item.content)) {
		for (const block of item.content.filter(isRecord)) if (block.type === "tool_use") calls.push({ id: String(block.id ?? ""), name: String(block.name ?? ""), args: canonical(block.input ?? {}) });
	}
	return calls;
}

const sameCalls = (a: readonly Call[], b: readonly Call[]): boolean => a.length === b.length && a.every((call, index) => call.id === b[index]!.id && call.name === b[index]!.name && call.args === b[index]!.args);

/**
 * Takes from `produced` what the added messages of a request use, and says what could not be matched. All or nothing: a refused
 * request takes nothing, so a correct retry still finds its evidence.
 */
export function matchAdded(produced: Produced, added: readonly Message[]): string | null {
	const left: Produced = { answers: [...produced.answers], results: [...produced.results], calls: [...produced.calls], thinking: produced.thinking };
	const take = <T>(list: T[], test: (item: T) => boolean): boolean => {
		const at = list.findIndex(test);
		if (at < 0) return false;
		list.splice(at, 1);
		return true;
	};
	for (const message of added) {
		const item = message.item;
		if (message.role === "assistant") {
			const calls = callsOf(item);
			const text = Array.isArray(item.content) ? item.content.filter(isRecord).filter((block) => block.type === "text").map((block) => String(block.text ?? "")).join("") : textOf(item.content);
			if (!take(left.answers, (answer) => answer.text === text && sameCalls(answer.calls, calls))) return "una respuesta del modelo que Pi no produjo";
			for (const call of calls) take(left.calls, (known) => known.id === call.id);
		} else if (message.role === "tool" || message.role === "function_call_output") {
			const id = String(item.tool_call_id ?? item.call_id ?? "");
			if (!take(left.results, (result) => result.id === id && result.text === message.text)) return "un resultado de herramienta que Pi no produjo";
		} else if (message.role === "user" && message.onlyToolResults) {
			// Several results grouped in one message: each is matched on its own.
			for (const block of (item.content as unknown[]).filter(isRecord)) {
				const id = String(block.tool_use_id ?? "");
				const text = textOf(block.content);
				if (!take(left.results, (result) => result.id === id && result.text === text)) return "un resultado de herramienta que Pi no produjo";
			}
		} else if (message.role === "function_call") {
			const call = { id: String(item.call_id ?? item.id ?? ""), name: String(item.name ?? ""), args: canonical(item.arguments ?? {}) };
			if (!take(left.calls, (known) => known.id === call.id && known.name === call.name && known.args === call.args)) return "una llamada a herramienta que Pi no produjo";
		} else if (message.role === "reasoning") {
			if (left.thinking <= 0) return "un razonamiento que Pi no produjo";
			left.thinking -= 1;
		} else {
			return "se añadió un mensaje que no es del modelo ni de idu_do";
		}
	}
	Object.assign(produced, left);
	return null;
}

/** What the model and the tool may add to a conversation between two requests of one run. */
const ADDED_BY_THE_RUN = new Set(["assistant", "tool", "function_call", "function_call_output", "reasoning"]);

function neutral(payload: unknown): unknown {
	if (!isRecord(payload)) return payload;
	const copy: Record<string, unknown> = { ...payload, tools: [] };
	if ("messages" in copy) copy.messages = [{ role: "user", content: "." }];
	if ("input" in copy) copy.input = ".";
	if ("system" in copy) copy.system = "";
	if ("instructions" in copy) copy.instructions = "";
	return copy;
}

/** Pi gives only its own API: the port is another one in tests. */
export default function podaIduDoExtension(pi: PiApi, _context?: unknown, port: PodaAgentPort = idupiAgentPort()): void {
	const env = process.env;
	const inbox = takeUserInbox(env);
	// Read once and removed from the environment so that no agent started from here inherits them.
	const sources = sourcesFromEnv(env);
	const manos = env.PODA_DO_MANOS === "1";
	delete env.PODA_DO_SOURCES;
	delete env.PODA_DO_MANOS;
	const expectedPrompt = env.PODA_PROMPT_SHA256 ?? "";
	const resumed = env.PODA_RESUMED === "1";
	const options: DelegateToolOptions = {
		port,
		workingDir: env.PODA_DO_CWD || process.cwd(),
		clean: env.PODA_DO_CLEAN !== "0",
		parent: `poda-terminal:${env.PODA_TERMINAL_ID ?? "unknown"}:${env.PODA_TURN_ID ?? "unknown"}`,
		floor: env.PODA_DO_FLOOR === "critico" ? ("critico" as const) : ("normal" as const),
		active: new Set<PodaAgentCall>(),
		runs: new Map(),
		closed: { value: false },
		started: { count: 0 },
		conversation: podaConversationName(env),
		memory: { recent: () => filePodaProjectMemory(env.PODA_DO_CWD || process.cwd()).recent?.() ?? [], current: { cli: env.PODA_ORCH_CLI, id: env.PODA_ORCH_SESSION } },
		recalled: { at: null as number | null, needs: new Map<string, number>() },
		busy: new Map<string, number>(),
		answered: new Map(),
		writing: { count: 0 },
		testing: { count: 0 },
		needPredictions: new Map(),
		predictionHits: new Set(),
		armarioTurn: {},
		ledger: pricedLedger(filePodaDelegationLedger()),
		namedSlots: namedSlotsFromEnv(env),
		sources,
		manos,
		...(inbox ? { inbox } : {}),
	};
	const doDescription = podaDoTool({ workingDir: options.workingDir }).description;
	/** idu_do as PODA declares it: what every request must tell the model of it, word for word. */
	const doDeclaration = canonicalJson({ description: doDescription, parameters: PODA_DO_TOOL.inputSchema });
	pi.registerTool({
		name: PODA_DO_TOOL.name,
		label: PODA_DO_TOOL.name,
		description: doDescription,
		parameters: PODA_DO_TOOL.inputSchema,
		async execute(_id: string, params: unknown, signal?: AbortSignal) {
			// The signal is of this call: it stops the agent that this call waits for. The rest end with the session.
			const result = await callDelegateTool(params, options, { ...(signal ? { signal } : {}), deferAnswerDelivery: true });
			const text = result.content.map((part) => part.text).join("\n");
			if (result.isError) throw new Error(text);
			// The answer counts as given only after a return that was not aborted.
			if (!signal?.aborted) markAnswerDelivered(result);
			return { content: [{ type: "text", text }], details: {} };
		},
	});
	/** Why the run is not clean, from what was seen before it started. Null: nothing seen yet, which is not clean either. */
	let runProblem: string | null = "el arranque no pasó por PODA";
	pi.on("before_agent_start", (event) => {
		const problem = cleanPromptOptions(event.systemPromptOptions);
		const prompt = typeof event.prompt === "string" ? event.prompt : "";
		runProblem = problem ?? (event.messageType !== "user" ? "la ejecución no la empezó un mensaje" : !expectedPrompt || sha(prompt) !== expectedPrompt ? "el mensaje no es el que envió PODA" : null);
		builtSystem = typeof event.systemPrompt === "string" ? event.systemPrompt : null;
		return undefined;
	});
	/** The system prompt that Pi built for the run, as it was handed to this extension. */
	let builtSystem: string | null = null;
	/** Texts of what Pi itself produced during the run and has not yet been seen in a request: answers and tool results. */
	const produced = emptyProduced();
	pi.on("message_end", (event) => {
		if (isRecord(event.message)) recordProduced(produced, event.message);
		return undefined;
	});
	let firstSystem: string | null = null;
	let previous: Message[] | null = null;
	pi.on("before_provider_request", (event, ctx) => {
		const tools = payloadToolNames(event.payload);
		const system = payloadSystem(event.payload);
		const messages = payloadMessages(event.payload);
		let problem: string | null = runProblem;
		if (!problem && (tools.length !== 1 || tools[0] !== "idu_do")) problem = `herramientas: ${tools.join(", ") || "ninguna"}`;
		if (!problem && !messages) problem = "no reconozco la forma de la petición";
		if (!problem && payloadToolDeclaration(event.payload, "idu_do") !== doDeclaration) problem = "idu_do no llega como PODA lo declaró (su descripción o sus parámetros cambiaron)";
		// One system prompt, and it is the one that Pi built: nothing added beside it, nothing changed in it.
		const single = singleSystem(event.payload);
		if (!problem && (single === null || builtSystem === null || single !== builtSystem)) problem = single === null ? "la petición no trae un único prompt de sistema" : "el prompt del sistema no es el que construyó Pi";
		if (!problem && messages) {
			if (previous === null) {
				const last = messages.at(-1);
				if (!last || last.role !== "user" || !last.onlyText || sha(last.text) !== expectedPrompt) problem = "el último mensaje no es el que envió PODA";
				else if (!resumed && messages.length !== 1) problem = `la conversación nueva trae ${messages.length - 1} mensajes de más`;
			} else {
				const kept = previous.every((message, index) => messages[index]?.raw === message.raw);
				const added = messages.slice(previous.length);
				if (!kept) problem = "cambió la conversación anterior";
				else if (added.some((message) => !ADDED_BY_THE_RUN.has(message.role) && !(message.role === "user" && message.onlyToolResults))) problem = "se añadió un mensaje que no es del modelo ni de idu_do";
				// Every added message must be something that Pi produced in this run, once: an answer by its text and its calls, a result by
				// the id of its call and its text.
				else problem = matchAdded(produced, added);
			}
		}
		if (!problem && firstSystem !== null && system !== firstSystem) problem = "el prompt del sistema cambió durante la sesión";
		const first = firstSystem === null;
		if (first) firstSystem = system;
		// A refused request is not a baseline: the next one is compared with the last request that was let through.
		if (messages && problem === null) previous = messages;
		if (first) pi.appendEntry(PODA_INVENTORY_ENTRY, { tools, systemChars: system.length, clean: problem === null, problem });
		else if (problem) pi.appendEntry(PODA_VIOLATION_ENTRY, { tools, problem });
		if (problem === null) return undefined;
		// Aborting stops the request before it leaves; the empty payload is for the case that it did not.
		ctx.abort?.();
		return neutral(event.payload);
	});
	// Pi waits for this before it leaves: until then an agent could go on alone.
	pi.on("session_shutdown", () => stopAllRuns(options));
	whenOwnerEnds(env, () => void stopAllRuns(options));
}
