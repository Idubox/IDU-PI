/**
 * PODA P07.5 - how many input tokens a request may cost, before it is sent.
 *
 * Without a profile the broker reserves one token for every byte of the body.
 * With one, a request that only adds messages to an observed request reserves
 * the input that the provider reported for that one, plus one token for every
 * byte that was added. Nothing here is a statistic about how dense the text is:
 * a byte-level tokenizer never makes more tokens than bytes, and the rest was
 * already counted.
 *
 * Everything that could break that rule goes back to one token per byte before
 * the request is sent: text that was removed or edited (a template may show
 * again what it had hidden), another model, tools or parameters, content that
 * is not text, and telemetry that does not add up.
 */

/** The profile never reserves less than this, whatever the provider reported. Real requests had 3.5 or more. */
export const PODA_RESERVATION_MAX_BYTES_PER_TOKEN = 3;
/** Real requests had at most 4.7. A report above this left something out, such as the cached part. */
export const PODA_ANCHOR_MAX_BYTES_PER_TOKEN = 5;
/** The template writes every argument of a tool call between tags of 14 tokens, longer than in the request. */
export const PODA_TOOL_ARGUMENT_TAG_TOKENS = 24;

export interface PodaInputReservationProfile {
	readonly profileId: string;
	/** Exact model it was studied for. The mission refuses another one. */
	readonly model: string;
	readonly provenance: string;
}

export interface PodaInputAnchor {
	/** The most input that the provider's report can stand for. */
	readonly inputTokens: number;
	/** The most tokens that what was added since then can have. */
	readonly addedTokens: number;
}

export interface PodaInputEstimate {
	readonly tokens: number;
	readonly basis: "byte_ceiling" | "observed_anchor";
}

/** The broker runs this same source inside its container, so it uses nothing from outside the function. */
export function estimatePodaInputTokens(bodyBytes: number, anchor: PodaInputAnchor | null, maxBytesPerToken: number): PodaInputEstimate {
	if (!anchor) return { tokens: bodyBytes, basis: "byte_ceiling" };
	// Two sources that fail for different reasons: the report of the provider and the size of the body.
	const tokens = Math.max(anchor.inputTokens + anchor.addedTokens, Math.ceil(bodyBytes / maxBytesPerToken));
	return tokens < bodyBytes ? { tokens, basis: "observed_anchor" } : { tokens: bodyBytes, basis: "byte_ceiling" };
}

/**
 * The most tokens that `next` adds to `previous`, or null when `next` is not
 * the same request with more messages at the end. Nothing from outside, as above.
 */
export function podaAddedInputTokens(previousRaw: string, nextRaw: string, toolArgumentTagTokens: number): number | null {
	const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
	const known = ["role", "content", "name", "tool_calls", "tool_call_id", "reasoning_content", "refusal"];
	let previous: unknown;
	let next: unknown;
	try {
		previous = JSON.parse(previousRaw);
		next = JSON.parse(nextRaw);
	} catch {
		return null;
	}
	if (!isObject(previous) || !isObject(next) || !Array.isArray(previous.messages) || !Array.isArray(next.messages)) return null;
	const before = previous.messages as unknown[];
	const after = next.messages as unknown[];
	// Without tools the template hides earlier reasoning, and what it hides depends on the later messages.
	if (!Array.isArray(next.tools) || next.tools.length === 0) return null;
	if (before.length === 0 || after.length < before.length) return null;
	if (JSON.stringify({ ...previous, messages: null }) !== JSON.stringify({ ...next, messages: null })) return null;
	if (JSON.stringify(before) !== JSON.stringify(after.slice(0, before.length))) return null;
	let tokens = 0;
	for (const message of after.slice(before.length)) {
		if (!isObject(message) || !["user", "assistant", "tool"].includes(String(message.role))) return null;
		if (Object.keys(message).some((key) => !known.includes(key))) return null;
		const { content } = message;
		const isText =
			content === undefined || content === null || typeof content === "string" ||
			(Array.isArray(content) && content.every((part) => isObject(part) && part.type === "text" && typeof part.text === "string"));
		if (!isText) return null;
		tokens += new TextEncoder().encode(JSON.stringify(message)).length + 1;
		if (message.tool_calls === undefined) continue;
		if (!Array.isArray(message.tool_calls)) return null;
		for (const call of message.tool_calls as unknown[]) {
			const fn = isObject(call) ? call.function : null;
			if (!isObject(fn) || typeof fn.arguments !== "string") return null;
			let args: unknown = null;
			try {
				args = JSON.parse(fn.arguments);
			} catch {
				// The template writes arguments that are not JSON as one text.
			}
			tokens += toolArgumentTagTokens * (isObject(args) ? Object.keys(args).length : 1);
		}
	}
	return tokens;
}

export interface PodaPlannedAnchor {
	readonly inputTokens: number;
	readonly bodyBytes: number;
}

/**
 * The same estimate for a request that does not exist yet, when only its size
 * is known. It only plans: the broker estimates again from the real body.
 */
export function planPodaInputTokens(bodyBytes: number, anchor: PodaPlannedAnchor | null): number {
	return estimatePodaInputTokens(
		bodyBytes,
		anchor && bodyBytes >= anchor.bodyBytes ? { inputTokens: anchor.inputTokens, addedTokens: bodyBytes - anchor.bodyBytes } : null,
		PODA_RESERVATION_MAX_BYTES_PER_TOKEN,
	).tokens;
}

/**
 * The most input that a report can stand for, or null when it cannot anchor
 * anything. Some providers leave the cached part out of the input and report it
 * apart. The two meanings are told apart only when one is impossible, because
 * the request would have more tokens than its own reservation allows. Until
 * then both are covered by adding the cached part. Nothing from outside, as above.
 */
export function podaAnchorTokens(
	usage: { readonly input?: unknown; readonly cached?: unknown; readonly cacheWrite?: unknown; readonly output?: unknown; readonly total?: unknown },
	bodyBytes: number,
	previous: { readonly reportedTokens: number; readonly ceiling: number } | null,
	maxBytesPerToken: number,
): number | null {
	const { input, cached, cacheWrite, output, total } = usage;
	const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
	if (!isCount(input) || !isCount(cached) || !isCount(output) || !(cacheWrite === undefined || cacheWrite === null || isCount(cacheWrite))) return null;
	if (input === 0 || cached > input || input * maxBytesPerToken < bodyBytes) return null;
	// Without a total nothing confirms the parts, and one that does not match them says that something is missing.
	if (total !== input + output) return null;
	// More text cannot cost less: one of the two reports is not whole.
	if (previous && input < previous.reportedTokens) return null;
	const apart = [cached, cacheWrite ?? 0].filter((tokens) => tokens > 0);
	if (previous && apart.every((tokens) => input + tokens > previous.ceiling)) return input;
	return apart.reduce((sum, tokens) => sum + tokens, input);
}

export function validatePodaInputReservation(profile: PodaInputReservationProfile, model: string): string[] {
	const reasons: string[] = [];
	if (profile.model !== model) reasons.push(`inputReservation was studied for ${profile.model}, not for ${model}`);
	if (!profile.profileId?.trim() || !profile.provenance?.trim()) reasons.push("inputReservation needs a profileId and its provenance");
	return reasons;
}
