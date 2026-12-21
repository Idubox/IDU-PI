import type { FailureOrigin, ProtocolAnomalyCode, StructuredErrorClass } from "./types.js";

export interface SummaryOutcome {
	summary: string;
	protocolError?: string;
	anomalyCode?: ProtocolAnomalyCode;
	errorClass?: StructuredErrorClass;
	failureOrigin?: FailureOrigin;
	reportedModel?: string;
	emptyOutput: boolean;
	/** Set when the run ended well for its CLI but the summary is not a finished answer. */
	incomplete?: string;
}

/** The summary as a caller must read it: an unfinished one says so before its text. */
export const describeOutcome = (outcome: SummaryOutcome): string =>
	outcome.incomplete ? `[INCOMPLETE: ${outcome.incomplete}]\n\n${outcome.summary}` : outcome.summary;

/**
 * Why the last thing the model did is not a final answer. A warning and not a
 * failure: some workers finish the job and then close with one more command.
 */
function unfinishedReason(lines: string[]): string | undefined {
	const noFinal = "the worker stopped after using a tool, without a final message. The text below was written before that: check the work itself";
	const cut = "the model hit its length limit, so the text below is cut";
	const ended = (reason: unknown): string | undefined => (reason === "length" || reason === "max_tokens" ? cut : undefined);
	let stepReason: unknown;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (!lines[i].startsWith("{")) continue;
		let event: any;
		try {
			event = JSON.parse(lines[i]);
		} catch {
			continue;
		}
		// Claude and the CLIs that copy its format close with one `result`.
		if (event?.type === "result") return ended(event.stop_reason);
		// Pi writes whole messages.
		if (event?.type === "message_end" && event.message?.role === "assistant") {
			return event.message.stopReason === "toolUse" ? noFinal : ended(event.message.stopReason);
		}
		// OpenCode closes each step after its texts and tools.
		if (event?.type === "step_finish") stepReason ??= event.part?.reason;
		else if (event?.type === "tool_use" && event.part) return noFinal;
		else if (event?.type === "text" && event.part) return ended(stepReason);
	}
	return undefined;
}

interface EnvelopeErrorSignal {
	status?: number;
	code?: string;
	type?: string;
	message?: string;
}

export function classifyStructuredEnvelopeError(signal: EnvelopeErrorSignal): {
	errorClass: StructuredErrorClass;
	failureOrigin: FailureOrigin;
} {
	const status = typeof signal.status === "number" ? signal.status : undefined;
	const code = (signal.code || "").toLowerCase();
	const errType = (signal.type || "").toLowerCase();
	const msg = (signal.message || "").toLowerCase();

	if (
		status === 429 ||
		/rate_?limit|quota|insufficient_quota|usage_limit|credit/.test(code) ||
		/rate_?limit|quota/.test(errType)
	) {
		return { errorClass: "QUOTA_EXHAUSTED", failureOrigin: "provider_or_account" };
	}
	if (
		status === 401 ||
		/unauth|invalid_api_key|auth|token_expired|oauth/.test(code) ||
		/authentication|auth_error/.test(errType)
	) {
		return { errorClass: "AUTH_EXPIRED", failureOrigin: "provider_or_account" };
	}
	if (
		status === 403 ||
		/model_not_in_plan|permission_denied|forbidden|unsupported_model|model_not_found|model_unavailable|model_not_available/.test(code)
	) {
		return { errorClass: "MODEL_NOT_IN_PLAN", failureOrigin: "provider_or_account" };
	}
	if (
		status === 502 ||
		status === 503 ||
		status === 504 ||
		status === 529 ||
		/overloaded|service_unavailable|bad_gateway|gateway_timeout/.test(code) ||
		/overloaded/.test(errType)
	) {
		return { errorClass: "PROVIDER_UNAVAILABLE", failureOrigin: "provider_or_account" };
	}

	if (/\b(?:weekly limit|rate limit|quota exceeded|too many requests|usage limit|credit balance|429)\b/i.test(msg)) {
		return { errorClass: "QUOTA_EXHAUSTED", failureOrigin: "provider_or_account" };
	}
	if (/\b(?:unauthorized|authentication failed|invalid api key|token expired|re-?authenticate|oauth.*expired|401)\b/i.test(msg)) {
		return { errorClass: "AUTH_EXPIRED", failureOrigin: "provider_or_account" };
	}
	// "Model unavailable" is the provider's answer about one of its models, not a broken CLI: OpenCode reports a provider that
	// ran out this way, and taking it for the CLI's fault blocked every model of that CLI.
	if (/\b(?:model_not_in_plan|not in your plan|model not found|unsupported model|model (?:is )?(?:unavailable|not available)|no such model|unknown model|403)\b/i.test(msg)) {
		return { errorClass: "MODEL_NOT_IN_PLAN", failureOrigin: "provider_or_account" };
	}
	if (/\b(?:service unavailable|overloaded|bad gateway|gateway timeout|provider not available|502|503|504|529)\b/i.test(msg)) {
		return { errorClass: "PROVIDER_UNAVAILABLE", failureOrigin: "provider_or_account" };
	}

	return { errorClass: "HARNESS_ERROR_ENVELOPE", failureOrigin: "cli_protocol" };
}

function extractEnvelopeSignalFromObject(obj: unknown, fallbackMessage?: string): EnvelopeErrorSignal {
	if (!obj || typeof obj !== "object") {
		return { message: fallbackMessage };
	}
	const rec = obj as Record<string, unknown>;
	const data = rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : undefined;
	const rawStatus = rec.status ?? rec.statusCode ?? data?.status ?? data?.statusCode;
	const rawCode = rec.code ?? data?.code ?? rec.name;
	const rawType = rec.type ?? data?.type;
	const rawMsg = data?.message ?? rec.message ?? fallbackMessage;
	return {
		status: typeof rawStatus === "number" ? rawStatus : undefined,
		code: typeof rawCode === "string" ? rawCode : undefined,
		type: typeof rawType === "string" ? rawType : undefined,
		message: typeof rawMsg === "string" ? rawMsg : fallbackMessage,
	};
}

function extractReportedModelFromEvent(parsed: Record<string, unknown>): string | undefined {
	const directCandidates = [
		parsed.model,
		(parsed.message as Record<string, unknown> | undefined)?.model,
		(parsed.session as Record<string, unknown> | undefined)?.model,
		(parsed.meta as Record<string, unknown> | undefined)?.model,
		(parsed.result as Record<string, unknown> | undefined)?.model,
	];
	for (const candidate of directCandidates) {
		if (typeof candidate === "string" && candidate.trim() && candidate.trim().length <= 120) {
			return candidate.trim();
		}
	}
	if (parsed.modelUsage && typeof parsed.modelUsage === "object" && !Array.isArray(parsed.modelUsage)) {
		const keys = Object.keys(parsed.modelUsage as Record<string, unknown>).filter(Boolean);
		if (keys.length > 0 && keys[0].length <= 120) return keys[0];
	}
	return undefined;
}

const RAW_TOOL_CALL_LEAK_RE =
	/<tool_call>\s*<function=|<tool_call\b[^>]*>|<function=[a-z0-9_.-]+>[\s\S]*?<\/function>|<minimax:tool_call\b/i;

function stripCodeBlocksForAnomalyCheck(text: string): string {
	const lines = text.split(/\r?\n/);
	const outsideLines: string[] = [];
	let activeFenceChar: "`" | "~" | null = null;
	let activeFenceLen = 0;

	for (const line of lines) {
		if (activeFenceChar === null) {
			const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
			if (openMatch) {
				const fence = openMatch[1];
				const info = openMatch[2] ?? "";
				const fenceChar = fence[0] as "`" | "~";
				// Per CommonMark, backtick fence info strings cannot contain backticks
				// (otherwise it's an inline code span on the same line, not a fenced block).
				if (fenceChar === "~" || !info.includes("`")) {
					activeFenceChar = fenceChar;
					activeFenceLen = fence.length;
					continue;
				}
			}
			outsideLines.push(line);
		} else {
			const closeRe = new RegExp(`^\\s{0,3}${activeFenceChar}{${activeFenceLen},}\\s*$`);
			if (closeRe.test(line)) {
				activeFenceChar = null;
				activeFenceLen = 0;
			}
		}
	}

	// Strip inline code spans outside fenced blocks (supports multi-backtick spans).
	return outsideLines.join("\n").replace(/(`+)([^\r\n]*?)\1/g, "");
}

function hasLeakedToolCallMarkup(text: string, taskPrompt?: string): boolean {
	if (!text) return false;
	if (taskPrompt && /<tool_call|<function=|<minimax:tool_call/i.test(taskPrompt)) {
		return false;
	}
	const outsideCode = stripCodeBlocksForAnomalyCheck(text);
	return RAW_TOOL_CALL_LEAK_RE.test(outsideCode);
}

function hasStructuredDeliverable(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	if (/^[\[{][\s\S]*[\]}]$/.test(trimmed)) return true;
	return /```(?:json)?\s*[\r\n]+[\[{]/i.test(trimmed);
}

function referencesPriorDeliverable(text: string): boolean {
	return /\b(?:(?:delivered|provided|shown|printed|generated|submitted|completed|stands)\s+(?:as\s+delivered\s+)?above|above\s+(?:json|code|block|deliverable|output|response|analysis)|see\s+(?:the\s+)?above)\b/i.test(
		text,
	);
}

/**
 * Preserves an earlier fenced JSON deliverable when a trailing confirmation or
 * rejected `exit_plan_mode` turn replaces the final summary text.
 */
function withPriorStructuredDeliverable(trailing: string, assistantTexts: string[], sawExitPlanDenial: boolean): string {
	const cleanTrailing = trailing.trim();
	if (!cleanTrailing || hasStructuredDeliverable(cleanTrailing)) return cleanTrailing;
	if (!sawExitPlanDenial && !referencesPriorDeliverable(cleanTrailing)) return cleanTrailing;
	const prior = [...assistantTexts].map((t) => t.trim()).reverse().find((t) => hasStructuredDeliverable(t));
	return prior ? `${prior}\n\n${cleanTrailing}` : cleanTrailing;
}

/** A closing word that carries no answer of its own. */
const BARE_ACK_RE = /^\W*(?:(?:all |task )?(?:done|complete|completed|finished)|ok|okay|listo|hecho|terminado|completado)\W*$/iu;

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripBomAndAnsi(text: string): string {
	const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	return withoutBom.replace(ANSI_CSI_RE, "");
}

export function extractSummaryOutcome(
	stdout: string,
	harness = "",
	opts?: { task?: string },
): SummaryOutcome {
	const sanitizedStdout = stdout ? stripBomAndAnsi(stdout) : "";
	if (!sanitizedStdout.trim()) {
		return {
			summary: "",
			anomalyCode: "EMPTY_TERMINAL_RESULT",
			errorClass: "EMPTY_TERMINAL_RESULT",
			failureOrigin: "cli_protocol",
			emptyOutput: true,
		};
	}

	// The log header carries the whole prompt, which can be long and can quote a worker's events.
	const trimmed = sanitizedStdout
		.trim()
		.replace(/^=== IDU RUN START:[\s\S]*?\nRunner PID: [^\r\n]*\r?\n={20,}(?:[\r\n]+|$)/, "")
		.replace(/^=== IDU RUN START:[^=]+===\s*[\r\n]+(?:[^\r\n]+[\r\n]+){1,6}={20,}[\r\n]+/i, "");

	// Try parsing NDJSON lines (OpenCode / Claude stream-json / Command Code json / Pi json / mcode stream-json / kimi stream-json)
	const lines = trimmed.split("\n");
	const assistantTexts: string[] = [];
	const piTurnTexts: string[] = [];
	const piMessageEndTexts: string[] = [];
	let definitiveResult = "";
	let protocolError: string | undefined;
	let envelopeErrorSignal: EnvelopeErrorSignal | undefined;
	let reportedModel: string | undefined;
	let sawExitPlanDenial = false;
	let cmdcStreamedText = "";
	const normalizedHarness = harness.toLowerCase();
	const isCmdc = normalizedHarness === "commandcode" || normalizedHarness === "cmdc";
	const isAgy = normalizedHarness === "antigravity" || normalizedHarness === "agy";

	const errorLabelForHarness = (): string => {
		if (normalizedHarness === "qwen" || normalizedHarness === "qwen-code") return "Qwen Code error";
		if (normalizedHarness === "claude" || normalizedHarness === "claude-code") return "Claude Code error";
		if (normalizedHarness === "mcode" || normalizedHarness === "minimax-code") return "minimax Code error";
		if (normalizedHarness === "opencode") return "OpenCode error";
		if (normalizedHarness === "kimi" || normalizedHarness === "kimi-code") return "Kimi error";
		if (normalizedHarness === "codex") return "Codex error";
		if (normalizedHarness === "antigravity" || normalizedHarness === "agy") return "Antigravity error";
		return "Command Code error";
	};

	const pushContentBlocks = (content: unknown, target: string[]): void => {
		if (typeof content === "string") {
			if (content) target.push(content);
		} else if (Array.isArray(content)) {
			for (const c of content) {
				if (c && typeof c === "object" && (c as Record<string, unknown>).type === "text") {
					const txt = (c as Record<string, unknown>).text;
					if (typeof txt === "string" && txt) target.push(txt);
				}
			}
		}
	};

	for (const line of lines) {
		const l = line.trim();
		if (!l.startsWith("{") || !l.endsWith("}")) continue;
		try {
			const parsed = JSON.parse(l);

			if (parsed && typeof parsed === "object" && !reportedModel) {
				reportedModel = extractReportedModelFromEvent(parsed as Record<string, unknown>);
			}

			// minimax Code (mcode exec): supports both `--output-format json` (`exec.result`)
			// and `--output-format stream-json` (`exec.completed.result`).
			const execResult =
				parsed.type === "exec.result"
					? parsed
					: parsed.type === "exec.completed" && parsed.result?.type === "exec.result"
						? parsed.result
						: null;
			if (execResult) {
				if (typeof execResult.output === "string" && execResult.output.trim()) {
					definitiveResult = execResult.output.trim();
				} else if (typeof execResult.error === "string" && execResult.error.trim()) {
					const errText = `minimax Code error: ${execResult.error.trim()}`;
					definitiveResult = errText;
					protocolError = errText;
					envelopeErrorSignal = { message: execResult.error.trim() };
				}
			}

			// Claude Code & Qwen Code final result event
			if (parsed.type === "result" && typeof parsed.result === "string" && parsed.result.trim()) {
				if (parsed.is_error === true) {
					const errText = `${errorLabelForHarness()}: ${parsed.result.trim()}`;
					definitiveResult = errText;
					protocolError = errText;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.error ?? parsed, parsed.result.trim());
				} else {
					definitiveResult = parsed.result.trim();
				}
			}
			if (
				parsed.type === "result" &&
				Array.isArray(parsed.permission_denials) &&
				parsed.permission_denials.some(
					(entry: unknown) => entry && typeof entry === "object" && (entry as Record<string, unknown>).tool_name === "exit_plan_mode",
				)
			) {
				sawExitPlanDenial = true;
			}

			// Command Code (cmdc) / Qwen / Claude error envelope on `type: "result"`
			if (parsed.type === "result") {
				if (typeof parsed.finalText === "string" && parsed.finalText.trim() && parsed.is_error !== true && !parsed.error) {
					definitiveResult = parsed.finalText.trim();
				} else if (parsed.error && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
					const errText = `${errorLabelForHarness()}: ${parsed.error.message.trim()}`;
					definitiveResult = errText;
					protocolError = errText;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.error, parsed.error.message.trim());
				} else if (typeof parsed.error === "string" && parsed.error.trim()) {
					const errText = `${errorLabelForHarness()}: ${parsed.error.trim()}`;
					definitiveResult = errText;
					protocolError = errText;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed, parsed.error.trim());
				} else if (parsed.is_error && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
					const joined = parsed.errors
						.map((item: unknown) => (typeof item === "string" ? item : JSON.stringify(item)))
						.filter(Boolean)
						.join("; ");
					if (joined) {
						const errText = `${errorLabelForHarness()}: ${joined}`;
						definitiveResult = errText;
						protocolError = errText;
						envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.errors[0], joined);
					}
				} else if (parsed.is_error === true && !protocolError) {
					protocolError = `${errorLabelForHarness()}: reported is_error=true without message`;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed);
				}
			}

			// OpenCode NDJSON top-level error event (e.g. variant/model/auth error)
			if (parsed.type === "error" && parsed.error && typeof parsed.error === "object") {
				const errMsg = parsed.error.data?.message ?? parsed.error.message;
				if (typeof errMsg === "string" && errMsg.trim()) {
					const errText = `${errorLabelForHarness()}: ${errMsg.trim()}`;
					if (!definitiveResult) definitiveResult = errText;
					protocolError = errText;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.error, errMsg.trim());
				}
			}

			// Command Code (cmdc) event stream (run_end, error, or text_delta)
			if (parsed.type === "event" && parsed.event) {
				if (parsed.event.type === "run_end" && typeof parsed.event.result?.finalText === "string" && parsed.event.result.finalText.trim()) {
					definitiveResult = parsed.event.result.finalText.trim();
				} else if (parsed.event.type === "error") {
					const errMsg = parsed.event.error?.message ?? parsed.event.message ?? parsed.event.error;
					if (typeof errMsg === "string" && errMsg.trim()) {
						const errText = `${errorLabelForHarness()}: ${errMsg.trim()}`;
						if (!definitiveResult) definitiveResult = errText;
						protocolError = errText;
						envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.event.error ?? parsed.event, errMsg.trim());
					}
				} else if (parsed.event.type === "text_delta" && typeof parsed.event.delta === "string") {
					cmdcStreamedText += parsed.event.delta;
				}
			}

			// Antigravity (agy) result events (stream-json or json)
			if (parsed.event === "result" && typeof parsed.result?.response === "string" && parsed.result.response.trim()) {
				definitiveResult = parsed.result.response.trim();
			} else if (isAgy && typeof parsed.response === "string" && parsed.response.trim()) {
				definitiveResult = parsed.response.trim();
			}

			// Codex & mcode stream-json `item.completed` agent messages (skip reasoning/tool items)
			if (parsed.type === "item.completed" && parsed.item && typeof parsed.item === "object") {
				if (parsed.item.type === "agent_message" || parsed.item.type === "message") {
					const itemText = parsed.item.text ?? parsed.item.content;
					if (typeof itemText === "string" && itemText) {
						assistantTexts.push(itemText);
					}
				}
			}

			// Pi / gentle-shell `--mode json` assistant messages (prefer turn_end, avoid agent_end duplication)
			if (parsed.type === "turn_end" && parsed.message?.role === "assistant") {
				pushContentBlocks(parsed.message.content, piTurnTexts);
			} else if (parsed.type === "message_end" && parsed.message?.role === "assistant") {
				pushContentBlocks(parsed.message.content, piMessageEndTexts);
			}

			// OpenCode NDJSON & Kimi stream-json events
			if (parsed.type === "text") {
				if (typeof parsed.text === "string" && parsed.text) {
					assistantTexts.push(parsed.text);
				} else if (parsed.part && typeof parsed.part.text === "string" && parsed.part.text) {
					assistantTexts.push(parsed.part.text);
				}
			} else if (parsed.type === "agent_message" && typeof parsed.message === "string") {
				assistantTexts.push(parsed.message);
			} else if ((parsed.type === "message" || !parsed.type) && parsed.role === "assistant") {
				pushContentBlocks(parsed.content, assistantTexts);
			}

			// Claude & Qwen stream-json assistant events
			if (parsed.type === "assistant" && parsed.message?.content) {
				pushContentBlocks(parsed.message.content, assistantTexts);
			}
		} catch {
			// not valid JSON line, ignore
		}
	}

	if (piTurnTexts.length > 0) {
		assistantTexts.push(...piTurnTexts);
	} else if (piMessageEndTexts.length > 0) {
		assistantTexts.push(...piMessageEndTexts);
	}

	if (cmdcStreamedText.trim()) {
		assistantTexts.push(cmdcStreamedText.trim());
	}

	let summary = "";
	if (definitiveResult) {
		summary = withPriorStructuredDeliverable(definitiveResult, assistantTexts, sawExitPlanDenial);
	} else if (assistantTexts.length > 0) {
		const nonEmpty = assistantTexts.map((t) => t.trim()).filter(Boolean);
		if (nonEmpty.length > 0) {
			// The last message is the answer, however short ("31 passed, 0 failed"). Only a bare
			// acknowledgement gives way to the message before it.
			const lastMeaningful = [...nonEmpty].reverse().find((t) => !BARE_ACK_RE.test(t)) ?? nonEmpty[nonEmpty.length - 1];
			summary = withPriorStructuredDeliverable(lastMeaningful, nonEmpty, sawExitPlanDenial);
		}
	} else {
		// Plain-text fallback: strip the footer marker
		const cleaned = trimmed
			.replace(/(?:^|[\r\n]+)=== PROCESS (?:CLOSED|EXITED|ERROR)[^\r\n]*===[\r\n]*$/i, "")
			.trim();

		// If the harness is cmdc/commandcode, or output is an unparsed NDJSON stream, never leak raw NDJSON
		const events = cleaned.replace(/^(?:\[lab\][^\n]*\n)+/, "");
		const looksLikeNdjson = events.startsWith("{") && events.endsWith("}") && events.includes("\n{");
		const looksLikeSingleJson = cleaned.startsWith("{") && cleaned.endsWith("}");
		if (!looksLikeNdjson && !(isCmdc && looksLikeSingleJson)) {
			summary = isCmdc ? "" : cleaned;
		}
	}

	const emptyOutput = !summary.trim();
	if (protocolError) {
		const classified = classifyStructuredEnvelopeError(envelopeErrorSignal ?? { message: protocolError });
		return {
			summary,
			protocolError,
			anomalyCode: "HARNESS_ERROR_ENVELOPE",
			errorClass: classified.errorClass,
			failureOrigin: classified.failureOrigin,
			...(reportedModel ? { reportedModel } : {}),
			emptyOutput,
		};
	}
	if (!emptyOutput && hasLeakedToolCallMarkup(summary, opts?.task)) {
		return {
			summary,
			protocolError: "Malformed tool-call markup leaked as plain text instead of executing tools",
			anomalyCode: "MALFORMED_TOOL_CALL_TEXT",
			errorClass: "MALFORMED_TOOL_CALL_TEXT",
			failureOrigin: "cli_protocol",
			...(reportedModel ? { reportedModel } : {}),
			emptyOutput: false,
		};
	}
	if (emptyOutput) {
		return {
			summary: "",
			anomalyCode: "EMPTY_TERMINAL_RESULT",
			errorClass: "EMPTY_TERMINAL_RESULT",
			failureOrigin: "cli_protocol",
			...(reportedModel ? { reportedModel } : {}),
			emptyOutput: true,
		};
	}
	const incomplete = unfinishedReason(lines);
	return {
		summary,
		...(reportedModel ? { reportedModel } : {}),
		emptyOutput: false,
		...(incomplete ? { incomplete } : {}),
	};
}

export function extractCleanSummary(stdout: string, harness = ""): string {
	return extractSummaryOutcome(stdout, harness).summary;
}
