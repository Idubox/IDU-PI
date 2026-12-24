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
const ENTRY_FIELDS = new Set(["type", "name", "description", "parameters", "strict", "function", "input_schema", "cache_control", "eager_input_streaming"]);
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
	if ([tool.strict, tool.eager_input_streaming].some((flag) => flag !== undefined && typeof flag !== "boolean")) return "?";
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
	let parameters = entry.parameters ?? entry.input_schema ?? fn.parameters ?? null;
	// Pi writes an empty `required` for Anthropic when a tool asks for nothing: it says the same as none.
	if (isRecord(parameters) && Array.isArray(parameters.required) && parameters.required.length === 0) {
		const { required: _none, ...rest } = parameters;
		parameters = rest;
	}
	return canonicalJson({ description: entry.description ?? fn.description ?? null, parameters });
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
	/** The provider shape that produced this message, set for items whose role alone does not tell it (responses assistant messages). */
	readonly shape?: RequestShape;
	/** Text of the message, for the checks of the prompt and of where an answer came from. */
	readonly text: string;
	/** Only text: no image, file or other block that the hash of the prompt would not cover. */
	readonly onlyText: boolean;
	/** Only results of tools: what the provider sends back after a tool call. */
	readonly onlyToolResults: boolean;
	readonly raw: string;
	readonly item: Record<string, unknown>;
}

/** The role of an item of the conversation: its role, or its type when it has no role. The same rule for every check. */
const roleOf = (item: Record<string, unknown>): string => (typeof item.role === "string" ? item.role : typeof item.type === "string" ? item.type : "?");

/** Provider shapes Pi speaks through this extension. Anything else is refused instead of guessed. */
type RequestShape = "chat" | "responses" | "anthropic";

/**
 * Top-level fields measured from Pi's request builders for each provider shape. The request may carry these and nothing else:
 * a field outside the list could bring context, tools or instructions from somewhere this check cannot read.
 */
const TOP_LEVEL_FIELDS: Record<RequestShape, ReadonlySet<string>> = {
	chat: new Set([
		"model", "messages", "stream", "stream_options", "store", "max_tokens", "max_completion_tokens", "temperature",
		"tools", "tool_choice", "priority", "tool_stream", "thinking", "enable_thinking", "reasoning_effort", "reasoning",
		"chat_template_kwargs", "chat_template_args", "thinking_token_budget", "prompt_cache_key", "prompt_cache_retention", "service_tier",
		"provider", "providerOptions"
	]),
	responses: new Set([
		"model", "input", "stream", "prompt_cache_key", "prompt_cache_retention", "prompt_cache_options", "store",
		"max_output_tokens", "temperature", "service_tier", "tools", "tool_choice", "reasoning", "include",
		// Always sent with a Codex account.
		"text", "parallel_tool_calls"
	]),
	anthropic: new Set([
		"model", "messages", "max_tokens", "stream", "system", "temperature", "tools", "tool_choice", "thinking",
		"metadata", "betas", "output_config", "fallbacks"
	])
};

const ROLE_WORDS = new Set(["system", "developer", "assistant", "user", "tool", "function_call", "function_call_output", "reasoning"]);

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	return Object.keys(value).every((key) => allowed.has(key));
}

const MAX_SETTING_WORD = 120;
const MAX_SETTING_PARTS = 80;

/** Settings of the request, such as which provider serves it: names, numbers and marks. A text for the model does not fit in one. */
function plainSetting(value: unknown): boolean {
	let parts = 0;
	const plain = (one: unknown): boolean => {
		if (++parts > MAX_SETTING_PARTS) return false;
		if (typeof one === "string") return one.length <= MAX_SETTING_WORD && !/\s/.test(one);
		if (Array.isArray(one)) return one.every(plain);
		if (isRecord(one)) return Object.entries(one).every(([key, inner]) => key.length <= MAX_SETTING_WORD && plain(inner));
		return one === null || typeof one === "number" || typeof one === "boolean";
	};
	return plain(value);
}

/** The fields beside the conversation that hold an object: none of them may carry a text. */
function plainSettings(payload: Record<string, unknown>): boolean {
	if (payload.parallel_tool_calls !== undefined && typeof payload.parallel_tool_calls !== "boolean") return false;
	if (payload.text !== undefined && !(isRecord(payload.text) && hasOnlyKeys(payload.text, new Set(["verbosity"])))) return false;
	return [payload.text, payload.provider, payload.providerOptions, payload.chat_template_kwargs, payload.chat_template_args].every((one) => one === undefined || plainSetting(one));
}

/** What Pi adds to the conversation when the effort changes: the new effort and nothing else. */
const isEffortItem = (item: Record<string, unknown>): boolean =>
	item.type === "configuration_update" && hasOnlyKeys(item, new Set(["type", "reasoning"])) && isRecord(item.reasoning) && hasOnlyKeys(item.reasoning, new Set(["effort"])) && plainSetting(item.reasoning.effort);

/** A message may say its role, and may repeat it as `type`; any other role word in `type` would be a second, conflicting role. */
function typeMatchesRole(item: Record<string, unknown>, role: string): boolean {
	if (item.type === undefined) return true;
	if (typeof item.type !== "string") return false;
	if (ROLE_WORDS.has(item.type)) return item.type === role;
	return item.type === "message" && ["system", "developer", "user", "assistant"].includes(role);
}

const TEXT_BLOCK_KEYS = new Set(["type", "text", "cache_control"]);

/** A plain text block, with at most a cache mark beside its text. */
function plainTextBlock(block: Record<string, unknown>, types: readonly string[]): string | null {
	if (!hasOnlyKeys(block, TEXT_BLOCK_KEYS) || typeof block.type !== "string" || !types.includes(block.type)) return null;
	if (typeof block.text !== "string") return null;
	if (block.cache_control !== undefined && !plainCacheControl(block.cache_control)) return null;
	return block.text;
}

const CHAT_IMAGE_KEYS = new Set(["type", "image_url", "cache_control"]);
const CHAT_IMAGE_URL_KEYS = new Set(["url", "detail"]);
function chatImageBlock(block: Record<string, unknown>): boolean {
	if (!hasOnlyKeys(block, CHAT_IMAGE_KEYS) || block.type !== "image_url") return false;
	if (block.cache_control !== undefined && !plainCacheControl(block.cache_control)) return false;
	const url = block.image_url;
	return typeof url === "string" || (isRecord(url) && hasOnlyKeys(url, CHAT_IMAGE_URL_KEYS) && typeof url.url === "string" && (url.detail === undefined || typeof url.detail === "string"));
}

const RESPONSES_IMAGE_KEYS = new Set(["type", "image_url", "detail"]);
function responsesImageBlock(block: Record<string, unknown>): boolean {
	return hasOnlyKeys(block, RESPONSES_IMAGE_KEYS) && block.type === "input_image" && typeof block.image_url === "string" && (block.detail === undefined || typeof block.detail === "string");
}

const ANTHROPIC_IMAGE_KEYS = new Set(["type", "source", "cache_control"]);
const ANTHROPIC_IMAGE_SOURCE_KEYS = new Set(["type", "media_type", "data", "url"]);
function anthropicImageBlock(block: Record<string, unknown>): boolean {
	if (!hasOnlyKeys(block, ANTHROPIC_IMAGE_KEYS) || block.type !== "image") return false;
	if (block.cache_control !== undefined && !plainCacheControl(block.cache_control)) return false;
	const source = block.source;
	if (!isRecord(source) || !hasOnlyKeys(source, ANTHROPIC_IMAGE_SOURCE_KEYS) || typeof source.type !== "string") return false;
	if (source.type === "url") return typeof source.url === "string";
	return source.type === "base64" && typeof source.media_type === "string" && typeof source.data === "string";
}

const SYSTEM_MESSAGE_KEYS = new Set(["role", "type", "content"]);
function validSystemMessage(message: unknown, role: string): boolean {
	if (!isRecord(message) || !hasOnlyKeys(message, SYSTEM_MESSAGE_KEYS) || !typeMatchesRole(message, role)) return false;
	return typeof message.content === "string" || (Array.isArray(message.content) && onlyTextBlocks(message.content));
}

const USER_MESSAGE_KEYS = new Set(["role", "type", "content"]);
const ANTHROPIC_TOOL_RESULT_KEYS = new Set(["type", "tool_use_id", "content", "is_error", "cache_control"]);

function chatUserContent(content: unknown): { text: string; onlyText: boolean } | null {
	if (typeof content === "string") return { text: content, onlyText: true };
	if (!Array.isArray(content)) return null;
	let text = "";
	let onlyText = true;
	for (const block of content) {
		if (!isRecord(block)) return null;
		if (block.type === "text") {
			const value = plainTextBlock(block, ["text"]);
			if (value === null) return null;
			text += value;
		} else if (chatImageBlock(block)) {
			onlyText = false;
		} else return null;
	}
	return { text, onlyText };
}

function responsesUserContent(content: unknown): { text: string; onlyText: boolean } | null {
	if (typeof content === "string") return { text: content, onlyText: true };
	if (!Array.isArray(content)) return null;
	let text = "";
	let onlyText = true;
	for (const block of content) {
		if (!isRecord(block)) return null;
		if (block.type === "input_text") {
			const value = plainTextBlock(block, ["input_text", "text"]);
			if (value === null) return null;
			text += value;
		} else if (responsesImageBlock(block)) {
			onlyText = false;
		} else return null;
	}
	return { text, onlyText };
}

function anthropicToolResult(block: Record<string, unknown>): { id: string; text: string } | null {
	if (!hasOnlyKeys(block, ANTHROPIC_TOOL_RESULT_KEYS) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") return null;
	if (block.is_error !== undefined && typeof block.is_error !== "boolean") return null;
	if (block.cache_control !== undefined && !plainCacheControl(block.cache_control)) return null;
	const content = block.content;
	if (typeof content === "string") return { id: block.tool_use_id, text: content };
	if (!Array.isArray(content)) return null;
	let text = "";
	for (const inner of content) {
		if (!isRecord(inner)) return null;
		if (inner.type === "text") {
			const value = plainTextBlock(inner, ["text"]);
			if (value === null) return null;
			text += value;
		} else return null; // idu_do answers with text alone.
	}
	return { id: block.tool_use_id, text };
}

function anthropicUserContent(content: unknown): { text: string; onlyText: boolean; onlyToolResults: boolean } | null {
	if (typeof content === "string") return { text: content, onlyText: true, onlyToolResults: false };
	if (!Array.isArray(content)) return null;
	let text = "";
	let onlyText = true;
	let onlyToolResults = content.length > 0;
	for (const block of content) {
		if (!isRecord(block)) return null;
		if (block.type === "text") {
			const value = plainTextBlock(block, ["text"]);
			if (value === null) return null;
			text += value;
			onlyToolResults = false;
		} else if (anthropicImageBlock(block)) {
			onlyText = false;
			onlyToolResults = false;
		} else if (block.type === "tool_result") {
			const result = anthropicToolResult(block);
			if (!result) return null;
			text += result.text;
			onlyText = false;
		} else return null;
	}
	return { text, onlyText, onlyToolResults };
}

const CHAT_ASSISTANT_KEYS = new Set(["role", "type", "content", "tool_calls", "reasoning_content", "reasoning", "reasoning_text", "reasoning_details", "reasoning_opaque"]);
const CHAT_TOOL_CALL_KEYS = new Set(["id", "type", "function"]);
const CHAT_TOOL_FUNCTION_KEYS = new Set(["name", "arguments"]);
const REASONING_DETAIL_KEYS = new Set(["type", "id", "format", "index", "summary", "text", "signature", "data"]);

function validChatToolCalls(value: unknown): boolean {
	if (!Array.isArray(value)) return false;
	return value.every((call) => {
		if (!isRecord(call) || !hasOnlyKeys(call, CHAT_TOOL_CALL_KEYS) || typeof call.id !== "string") return false;
		if (call.type !== undefined && call.type !== "function") return false;
		const fn = call.function;
		return isRecord(fn) && hasOnlyKeys(fn, CHAT_TOOL_FUNCTION_KEYS) && typeof fn.name === "string" && typeof fn.arguments === "string";
	});
}

function validReasoningDetails(value: unknown): boolean {
	if (!Array.isArray(value)) return false;
	return value.every((detail) => {
		if (!isRecord(detail) || !hasOnlyKeys(detail, REASONING_DETAIL_KEYS) || typeof detail.type !== "string") return false;
		if (detail.id !== undefined && typeof detail.id !== "string") return false;
		if (detail.format !== undefined && typeof detail.format !== "string") return false;
		if (detail.index !== undefined && typeof detail.index !== "number") return false;
		if (detail.type === "reasoning.summary") return typeof detail.summary === "string";
		if (detail.type === "reasoning.encrypted") return typeof detail.data === "string";
		return detail.type === "reasoning.text" && typeof detail.text === "string" && (detail.signature === undefined || typeof detail.signature === "string");
	});
}

function chatAssistantContent(content: unknown): { text: string; onlyText: boolean } | null {
	if (content === null || content === undefined) return { text: "", onlyText: true };
	if (typeof content === "string") return { text: content, onlyText: true };
	if (!Array.isArray(content)) return null;
	let text = "";
	for (const block of content) {
		if (!isRecord(block) || block.type !== "text") return null;
		const value = plainTextBlock(block, ["text"]);
		if (value === null) return null;
		text += value;
	}
	return { text, onlyText: true };
}

function anthropicAssistantContent(content: unknown): { text: string; onlyText: boolean } | null {
	if (typeof content === "string") return { text: content, onlyText: true };
	if (!Array.isArray(content)) return null;
	let text = "";
	let onlyText = true;
	for (const block of content) {
		if (!isRecord(block)) return null;
		if (block.type === "text") {
			const value = plainTextBlock(block, ["text"]);
			if (value === null) return null;
			text += value;
		} else if (block.type === "tool_use") {
			if (!hasOnlyKeys(block, new Set(["type", "id", "name", "input", "cache_control"])) || typeof block.id !== "string" || typeof block.name !== "string" || !isRecord(block.input)) return null;
			if (block.cache_control !== undefined && !plainCacheControl(block.cache_control)) return null;
			onlyText = false;
		} else if (block.type === "thinking") {
			if (!hasOnlyKeys(block, new Set(["type", "thinking", "signature", "cache_control"])) || typeof block.thinking !== "string") return null;
			if (block.signature !== undefined && typeof block.signature !== "string") return null;
			if (block.cache_control !== undefined && !plainCacheControl(block.cache_control)) return null;
			onlyText = false;
		} else if (block.type === "redacted_thinking") {
			if (!hasOnlyKeys(block, new Set(["type", "data"])) || typeof block.data !== "string") return null;
			onlyText = false;
		} else return null;
	}
	return { text, onlyText };
}

const RESPONSES_ASSISTANT_KEYS = new Set(["type", "role", "content", "status", "id", "phase"]);
const RESPONSES_OUTPUT_BLOCK_KEYS = new Set(["type", "text", "annotations"]);
const RESPONSES_FUNCTION_CALL_KEYS = new Set(["type", "id", "call_id", "name", "arguments", "status", "namespace"]);
const RESPONSES_FUNCTION_OUTPUT_KEYS = new Set(["type", "call_id", "output"]);
const RESPONSES_REASONING_KEYS = new Set(["type", "id", "summary", "content", "encrypted_content", "status"]);

function responsesAssistantContent(content: unknown): { text: string; onlyText: boolean } | null {
	if (typeof content === "string") return { text: content, onlyText: true };
	if (!Array.isArray(content)) return null;
	let text = "";
	for (const block of content) {
		if (!isRecord(block) || block.type !== "output_text" || !hasOnlyKeys(block, RESPONSES_OUTPUT_BLOCK_KEYS) || typeof block.text !== "string") return null;
		if (block.annotations !== undefined && (!Array.isArray(block.annotations) || block.annotations.length !== 0)) return null;
		text += block.text;
	}
	return { text, onlyText: true };
}

function responsesReasoningText(value: unknown, type: "summary_text" | "reasoning_text"): string | null {
	if (value === undefined || value === null) return "";
	if (!Array.isArray(value)) return null;
	const texts: string[] = [];
	for (const block of value) {
		if (!isRecord(block) || block.type !== type || typeof block.text !== "string" || !hasOnlyKeys(block, new Set(["type", "text"]))) return null;
		texts.push(block.text);
	}
	// Pi keeps the parts of a thinking apart with an empty line.
	return texts.join("\n\n");
}

function responsesOutputText(value: unknown): string | null {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return null;
	let text = "";
	for (const block of value) {
		if (!isRecord(block)) return null;
		if (block.type === "input_text") {
			const value = plainTextBlock(block, ["input_text", "text"]);
			if (value === null) return null;
			text += value;
		} else return null; // idu_do answers with text alone.
	}
	return text;
}

function requestShape(payload: Record<string, unknown>): RequestShape | null {
	if (payload.messages !== undefined && !Array.isArray(payload.messages)) return null;
	if (payload.input !== undefined && !Array.isArray(payload.input)) return null;
	if (Array.isArray(payload.messages) && Array.isArray(payload.input)) return null;
	if (Array.isArray(payload.input)) return "responses";
	if (!Array.isArray(payload.messages)) return null;
	if (payload.system !== undefined || payload.betas !== undefined || payload.output_config !== undefined || payload.fallbacks !== undefined || payload.metadata !== undefined) return "anthropic";
	const anthropicBlocks = payload.messages.some((item) => isRecord(item) && Array.isArray(item.content) && item.content.some((block) => isRecord(block) && ["tool_use", "tool_result", "thinking", "redacted_thinking", "image"].includes(String(block.type))));
	return anthropicBlocks ? "anthropic" : "chat";
}

/**
 * The conversation of a request, whatever its known shape. Null when the shape or any field, message or block is outside the
 * allowlist measured from Pi's requests: then the request is refused instead of letting an unread field reach the model.
 */
export function payloadMessages(payload: unknown): Message[] | null {
	if (!isRecord(payload)) return null;
	const shape = requestShape(payload);
	if (!shape || !hasOnlyKeys(payload, TOP_LEVEL_FIELDS[shape]) || !plainSettings(payload)) return null;
	const list = shape === "responses" ? payload.input : payload.messages;
	if (!Array.isArray(list)) return null;
	const messages: Message[] = [];
	for (const item of list) {
		if (!isRecord(item)) return null;
		if (isToolsItem(item)) {
			if (toolsOfItem(item) === null) return null;
			continue;
		}
		if (shape === "responses" && isEffortItem(item)) continue;
		const role = roleOf(item);
		if (!typeMatchesRole(item, role)) return null;
		if (role === "system" || role === "developer") {
			if (!validSystemMessage(item, role)) return null;
			continue;
		}
		if (shape === "chat") {
			if (!hasOnlyKeys(item, role === "assistant" ? CHAT_ASSISTANT_KEYS : role === "tool" ? new Set(["role", "type", "content", "tool_call_id", "name"]) : USER_MESSAGE_KEYS)) return null;
			if (role === "user") {
				const content = chatUserContent(item.content);
				if (!content) return null;
				messages.push({ role, text: content.text, onlyText: content.onlyText, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else if (role === "assistant") {
				const content = chatAssistantContent(item.content);
				if (!content) return null;
				if (item.tool_calls !== undefined && !validChatToolCalls(item.tool_calls)) return null;
				for (const field of ["reasoning_content", "reasoning", "reasoning_text", "reasoning_opaque"] as const) if (item[field] !== undefined && typeof item[field] !== "string") return null;
				if (item.reasoning_details !== undefined && !validReasoningDetails(item.reasoning_details)) return null;
				messages.push({ role, text: content.text, onlyText: content.onlyText, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else if (role === "tool") {
				// A string, or text blocks when the provider wants a cache mark on the last result.
				const content = item.content === null ? null : chatAssistantContent(item.content);
				if (!content || typeof item.tool_call_id !== "string" || (item.name !== undefined && typeof item.name !== "string")) return null;
				messages.push({ role, text: content.text, onlyText: true, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else return null;
		} else if (shape === "anthropic") {
			if (!hasOnlyKeys(item, new Set(["role", "type", "content"]))) return null;
			if (role === "user") {
				const content = anthropicUserContent(item.content);
				if (!content) return null;
				messages.push({ role, text: content.text, onlyText: content.onlyText, onlyToolResults: content.onlyToolResults, raw: JSON.stringify(item), item });
			} else if (role === "assistant") {
				const content = anthropicAssistantContent(item.content);
				if (!content) return null;
				messages.push({ role, text: content.text, onlyText: content.onlyText, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else return null;
		} else {
			if (role === "user") {
				if (!hasOnlyKeys(item, USER_MESSAGE_KEYS)) return null;
				const content = responsesUserContent(item.content);
				if (!content) return null;
				messages.push({ role, text: content.text, onlyText: content.onlyText, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else if (role === "assistant") {
				if (item.type !== "message" || item.role !== "assistant" || !hasOnlyKeys(item, RESPONSES_ASSISTANT_KEYS)) return null;
				if (item.status !== undefined && typeof item.status !== "string") return null;
				if (item.id !== undefined && typeof item.id !== "string") return null;
				if (item.phase !== undefined && typeof item.phase !== "string") return null;
				const content = responsesAssistantContent(item.content);
				if (!content) return null;
				messages.push({ role, shape, text: content.text, onlyText: content.onlyText, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else if (role === "function_call") {
				if (item.type !== "function_call" || !hasOnlyKeys(item, RESPONSES_FUNCTION_CALL_KEYS)) return null;
				for (const field of ["id", "call_id", "name", "arguments", "status", "namespace"] as const) if (item[field] !== undefined && typeof item[field] !== "string") return null;
				messages.push({ role, text: "", onlyText: true, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else if (role === "function_call_output") {
				if (item.type !== "function_call_output" || !hasOnlyKeys(item, RESPONSES_FUNCTION_OUTPUT_KEYS)) return null;
				if (item.call_id !== undefined && typeof item.call_id !== "string") return null;
				const text = responsesOutputText(item.output);
				if (text === null) return null;
				messages.push({ role, text, onlyText: true, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else if (role === "reasoning") {
				if (item.type !== "reasoning" || !hasOnlyKeys(item, RESPONSES_REASONING_KEYS)) return null;
				for (const field of ["id", "status", "encrypted_content"] as const) if (item[field] !== undefined && item[field] !== null && typeof item[field] !== "string") return null;
				const summary = responsesReasoningText(item.summary, "summary_text");
				const content = responsesReasoningText(item.content, "reasoning_text");
				if (summary === null || content === null) return null;
				messages.push({ role, text: summary + content, onlyText: true, onlyToolResults: false, raw: JSON.stringify(item), item });
			} else return null;
		}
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
			// A system message says its role, perhaps a type that agrees with it, and its text: any other field could say more.
			if (!validSystemMessage(message, role)) return null;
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
	answers: { readonly text: string; readonly calls: readonly Call[]; readonly thinking: boolean; readonly thinkingText?: string }[];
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
		const thinkingText = blocks.filter((block) => block.type === "thinking").map((block) => String(block.thinking ?? "")).join("");
		produced.answers.push({ text: blocks.filter((block) => block.type === "text").map((block) => String(block.text ?? "")).join(""), calls, thinking, thinkingText });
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

/** Pi keeps the two ids of a responses call as `call|item`, and sends the first as the id of the call and of its result. */
const sameId = (known: string, sent: string): boolean => known === sent || (known.includes("|") && known.slice(0, known.indexOf("|")) === sent);

/** `a` is what Pi produced, `b` what the request says. */
const sameCalls = (a: readonly Call[], b: readonly Call[]): boolean => a.length === b.length && a.every((call, index) => sameId(call.id, b[index]!.id) && call.name === b[index]!.name && call.args === b[index]!.args);

/**
 * Takes from `produced` what the added messages of a request use, and says what could not be matched. All or nothing: a refused
 * request takes nothing, so a correct retry still finds its evidence.
 */
export function matchAdded(produced: Produced, added: readonly Message[]): string | null {
	const left: Produced = { answers: [...produced.answers], results: [...produced.results], calls: [...produced.calls], thinking: produced.thinking };
	const thinkingTexts = produced.answers.filter((answer) => answer.thinking).map((answer) => answer.thinkingText ?? "");
	const take = <T>(list: T[], test: (item: T) => boolean): boolean => {
		const at = list.findIndex(test);
		if (at < 0) return false;
		list.splice(at, 1);
		return true;
	};
	const takeThinking = (text: string): boolean => {
		const at = thinkingTexts.findIndex((known) => known === text);
		if (at < 0) return false;
		thinkingTexts.splice(at, 1);
		return true;
	};
	for (const message of added) {
		const item = message.item;
		if (message.role === "assistant") {
			const calls = callsOf(item);
			const text = Array.isArray(item.content) ? item.content.filter(isRecord).filter((block) => block.type === "text" || block.type === "output_text").map((block) => String(block.text ?? "")).join("") : textOf(item.content);
			// A responses assistant message is text alone: its calls travel as separate function_call items, already matched by their own checks.
			const textOnlyMessage = message.shape === "responses";
			const at = left.answers.findIndex((answer) => answer.text === text && (textOnlyMessage || sameCalls(answer.calls, calls)));
			if (at < 0) return "una respuesta del modelo que Pi no produjo";
			const answer = left.answers.splice(at, 1)[0]!;
			if (answer.thinking) {
				takeThinking(answer.thinkingText ?? "");
				if (left.thinking > 0) left.thinking -= 1;
			}
			if (!textOnlyMessage) for (const call of calls) take(left.calls, (known) => sameId(known.id, call.id));
		} else if (message.role === "tool" || message.role === "function_call_output") {
			const id = String(item.tool_call_id ?? item.call_id ?? "");
			if (!take(left.results, (result) => sameId(result.id, id) && result.text === message.text)) return "un resultado de herramienta que Pi no produjo";
		} else if (message.role === "user" && message.onlyToolResults) {
			// Several results grouped in one message: each is matched on its own.
			for (const block of (item.content as unknown[]).filter(isRecord)) {
				const id = String(block.tool_use_id ?? "");
				const text = textOf(block.content);
				if (!take(left.results, (result) => sameId(result.id, id) && result.text === text)) return "un resultado de herramienta que Pi no produjo";
			}
		} else if (message.role === "function_call") {
			const call = { id: String(item.call_id ?? item.id ?? ""), name: String(item.name ?? ""), args: canonical(item.arguments ?? {}) };
			if (!take(left.calls, (known) => sameId(known.id, call.id) && known.name === call.name && known.args === call.args)) return "una llamada a herramienta que Pi no produjo";
		} else if (message.role === "reasoning") {
			if (left.thinking <= 0) return "un razonamiento que Pi no produjo";
			// A reasoning item with a summary must repeat thinking Pi actually produced, not any thinking block.
			if (message.text.length > 0 && !takeThinking(message.text)) return "un razonamiento que Pi no produjo";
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
	// Keep only what a provider needs to recognize the request; every field that could carry context, tools or instructions is dropped.
	const copy: Record<string, unknown> = { tools: [] };
	if (typeof payload.model === "string") copy.model = payload.model;
	if (typeof payload.stream === "boolean") copy.stream = payload.stream;
	if ("messages" in payload) copy.messages = [{ role: "user", content: "." }];
	else if ("input" in payload) copy.input = ".";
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
