/**
 * PODA P02.1.2 — Read-Only Codex Rollout Telemetry Inspector
 *
 * Extracts fine-grained per-call token telemetry, effective resolved policies
 * (`sandbox_policy`, `approval_policy`, `service_tier`), and structural prompt
 * context counts from Codex's local session rollout JSONL without:
 * - duplicating `src/usage.ts` token semantics (`codex_inclusive`, zero double-count)
 * - double-counting repeated/duplicate cumulative `token_count` frames
 * - persisting raw rollout transcripts, prompt contents, or credentials into memory
 * - fabricating causal attributions for observed token increments
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type RolloutMetricCertainty =
	| "rollout_exact"
	| "rollout_observed_structural"
	| "rollout_not_present";

export interface RolloutPerCallTokenSample {
	callIndex: number;
	timestamp: string | null;
	/** Cumulative-inclusive input tokens for this single model call (`last_token_usage.input_tokens`). */
	inputTokens: number;
	/** Cached input tokens within `inputTokens` (`last_token_usage.cached_input_tokens`). */
	cachedInputTokens: number;
	/** Derived fresh input tokens for this call (`max(0, inputTokens - cachedInputTokens)`). */
	uncachedInputTokens: number;
	cacheWriteInputTokens: number | null;
	outputTokens: number;
	reasoningOutputTokens: number | null;
	/** `cachedInputTokens / inputTokens` for this individual model call, or `null` when `inputTokens === 0`. */
	cacheReuseRatio: number | null;
	/**
	 * Observed change in `inputTokens` relative to the previous model call (`null` on call #1).
	 * Explicitly an OBSERVED increment — NOT a causal attribution to any single tool or prompt block.
	 */
	observedInputDeltaFromPreviousCall: number | null;
	/** Cumulative `total_token_usage.input_tokens` reported after this call (used for deduplication). */
	cumulativeInputTokensAfterCall: number | null;
	cumulativeOutputTokensAfterCall: number | null;
}

export interface RolloutEffectivePolicies {
	sandboxPolicy: string | null;
	approvalPolicy: string | null;
	model: string | null;
	effort: string | null;
	/** Effectively observed `service_tier` from `turn_context` (`null` if absent or explicitly null). */
	observedServiceTier: string | null;
	certainty: RolloutMetricCertainty;
	source: "codex_rollout_turn_context" | "not_available";
}

export interface RolloutEffectiveContextInventory {
	/** Total non-assistant preamble character count before the user task message. */
	totalPreambleChars: number;
	/** Character count of the final task prompt message (excludes AGENTS.md/system blocks). */
	userTaskPromptChars: number;
	/** `userTaskPromptChars / (totalPreambleChars + userTaskPromptChars)`, or `null` if empty. */
	taskPromptShareRatio: number | null;
	/** Character count of loaded `# AGENTS.md instructions` block (`0` if not loaded). */
	loadedAgentsMdChars: number;
	/** Character count of loaded `<skills_instructions>` block (`0` if not loaded). */
	loadedSkillsInstructionsChars: number;
	/** Number of `SKILL.md` references present inside loaded `<skills_instructions>`. */
	loadedSkillRefsCount: number;
	/** Whether `<!-- idu-pi:fleet -->` was detected inside loaded prompt blocks. */
	loadedIduPiFleetInstructions: boolean;
	/** Whether `engram-instructions` / `gentle-ai:engram-protocol` was detected inside loaded prompt blocks. */
	loadedEngramInstructions: boolean;
	/** Whether `codex_apps` appeared in tool/resource output items (observed occurrence only). */
	codexAppsObservedInOutputs: boolean;
	certainty: RolloutMetricCertainty;
	/** Explicit privacy guarantee: zero raw prompt text or credentials are stored in this summary. */
	rawContentStored: false;
}

export interface RolloutRateLimitSample {
	timestamp: string | null;
	primaryUsedPercent: number | null;
	primaryWindowMinutes: number | null;
	primaryResetsAtEpochSec: number | null;
	secondaryUsedPercent: number | null;
	secondaryWindowMinutes: number | null;
	secondaryResetsAtEpochSec: number | null;
	hasCredits: boolean | null;
	planType: string | null;
}

export interface CodexRolloutTelemetrySummary {
	provenance: "codex_local_rollout_jsonl";
	sessionId: string | null;
	cliVersion: string | null;
	rolloutFileFound: boolean;
	/** Exact number of deduplicated model calls observed via `token_count` events (`null` if none observed). */
	internalModelCallsObserved: number | null;
	internalModelCallsCertainty: RolloutMetricCertainty;
	/** Per-call token samples deduplicated against cumulative `total_token_usage` snapshots. */
	perCallTokens: RolloutPerCallTokenSample[];
	/** Aggregated totals across deduplicated calls (`codex_inclusive`, never double-counting cumulative frames). */
	aggregatedTokens: {
		inputTokens: number | null;
		cachedInputTokens: number | null;
		uncachedInputTokens: number | null;
		cacheWriteInputTokens: number | null;
		outputTokens: number | null;
		reasoningOutputTokens: number | null;
		grossTokens: number | null;
		newTokens: number | null;
		aggregateCacheReuseRatio: number | null;
		semantics: "codex_inclusive";
	};
	/**
	 * Cache reuse ratio on internal call #1 (`cachedInputTokens / inputTokens`), or `null` if unavailable.
	 * Indicator of prior-prefix reuse (including provider-side shared system prefixes on new sessions).
	 */
	firstCallCacheReuseRatio: number | null;
	firstCallCacheCertainty: RolloutMetricCertainty;
	effectivePolicies: RolloutEffectivePolicies;
	effectiveContext: RolloutEffectiveContextInventory;
	rateLimitsTimeline: RolloutRateLimitSample[];
	/** Non-secret diagnostic notes (never includes tokens/credentials/raw prompts). */
	notes: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function numOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function strOrNull(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function round4(n: number): number {
	return Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000;
}

/**
 * Recursively locates a Codex session rollout file matching `nativeSessionId`
 * under `<codexHome>/sessions/`. Bounded depth (YYYY/MM/DD = depth 4) so it
 * never walks arbitrary trees.
 */
export function findCodexRolloutFile(
	codexHome: string,
	nativeSessionId: string,
): string | null {
	const trimmedId = nativeSessionId.trim();
	if (!trimmedId) return null;
	const sessionsRoot = join(codexHome, "sessions");
	if (!existsSync(sessionsRoot)) return null;

	const stack: Array<{ dir: string; depth: number }> = [{ dir: sessionsRoot, depth: 0 }];
	const matches: string[] = [];

	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current.depth > 5) continue;
		let entries;
		try {
			entries = readdirSync(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(current.dir, entry.name);
			if (entry.isDirectory()) {
				stack.push({ dir: full, depth: current.depth + 1 });
			} else if (
				entry.isFile() &&
				entry.name.endsWith(".jsonl") &&
				entry.name.includes(trimmedId)
			) {
				matches.push(full);
			}
		}
	}

	if (matches.length === 0) return null;
	matches.sort();
	return matches[matches.length - 1];
}

/**
 * Parses a Codex rollout JSONL string into sanitized, deduplicated structured telemetry.
 *
 * Anti-double-count contract:
 * - Codex emits `event_msg` (`payload.type === "token_count"`) with both `last_token_usage`
 *   (per-call) and `total_token_usage` (cumulative). Duplicate frames carrying the exact same
 *   `(total_token_usage.input_tokens, total_token_usage.output_tokens)` tuple (or identical
 *   running totals with no new tokens) are skipped so cumulative snapshots are NEVER double-counted.
 * - `input_tokens` in Codex is `codex_inclusive` (already includes `cached_input_tokens`).
 */
export function parseCodexRolloutJsonl(jsonlText: string): CodexRolloutTelemetrySummary {
	let sessionId: string | null = null;
	let cliVersion: string | null = null;
	let effectivePolicies: RolloutEffectivePolicies = {
		sandboxPolicy: null,
		approvalPolicy: null,
		model: null,
		effort: null,
		observedServiceTier: null,
		certainty: "rollout_not_present",
		source: "not_available",
	};

	const perCallTokens: RolloutPerCallTokenSample[] = [];
	const seenCumulativeKeys = new Set<string>();
	let prevCumulativeInput = -1;
	let prevCumulativeOutput = -1;
	let prevCallInput: number | null = null;

	const rateLimitsTimeline: RolloutRateLimitSample[] = [];
	const notes: string[] = [];

	let totalPreambleChars = 0;
	let userTaskPromptChars = 0;
	let loadedAgentsMdChars = 0;
	let loadedSkillsInstructionsChars = 0;
	let loadedSkillRefsCount = 0;
	let loadedIduPiFleetInstructions = false;
	let loadedEngramInstructions = false;
	let codexAppsObservedInOutputs = false;
	let sawAnyPromptItem = false;

	let skippedDuplicateFrames = 0;
	let parseErrors = 0;

	for (const rawLine of jsonlText.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed.startsWith("{")) continue;
		let ev: Record<string, unknown>;
		try {
			const parsed = JSON.parse(trimmed);
			const rec = asRecord(parsed);
			if (!rec) continue;
			ev = rec;
		} catch {
			parseErrors += 1;
			continue;
		}

		const evType = typeof ev.type === "string" ? ev.type : "";
		const payload = asRecord(ev.payload);
		const timestamp = strOrNull(ev.timestamp);

		if (evType === "session_meta" && payload) {
			sessionId = strOrNull(payload.id) ?? sessionId;
			cliVersion = strOrNull(payload.cli_version) ?? cliVersion;
			continue;
		}

		if (evType === "turn_context" && payload) {
			const sbRaw = payload.sandbox_policy;
			const sbRec = asRecord(sbRaw);
			const sandboxPolicy =
				strOrNull(sbRec?.type) ?? strOrNull(sbRaw) ?? effectivePolicies.sandboxPolicy;
			const collabSettings = asRecord(asRecord(payload.collaboration_mode)?.settings);
			const approvalPolicy = strOrNull(payload.approval_policy) ?? effectivePolicies.approvalPolicy;
			const model = strOrNull(payload.model) ?? effectivePolicies.model;
			const effort =
				strOrNull(payload.effort) ??
				strOrNull(collabSettings?.reasoning_effort) ??
				effectivePolicies.effort;
			const observedServiceTier =
				strOrNull(payload.service_tier) ?? effectivePolicies.observedServiceTier;

			effectivePolicies = {
				sandboxPolicy,
				approvalPolicy,
				model,
				effort,
				observedServiceTier,
				certainty: "rollout_exact",
				source: "codex_rollout_turn_context",
			};
			continue;
		}

		if (evType === "event_msg" && payload && payload.type === "token_count") {
			const info = asRecord(payload.info);
			const last = asRecord(info?.last_token_usage);
			const total = asRecord(info?.total_token_usage);

			const rl = asRecord(payload.rate_limits);
			if (rl) {
				const primary = asRecord(rl.primary);
				const secondary = asRecord(rl.secondary);
				const credits = asRecord(rl.credits);
				rateLimitsTimeline.push({
					timestamp,
					primaryUsedPercent: numOrNull(primary?.used_percent),
					primaryWindowMinutes: numOrNull(primary?.window_minutes),
					primaryResetsAtEpochSec: numOrNull(primary?.resets_at),
					secondaryUsedPercent: numOrNull(secondary?.used_percent),
					secondaryWindowMinutes: numOrNull(secondary?.window_minutes),
					secondaryResetsAtEpochSec: numOrNull(secondary?.resets_at),
					hasCredits: typeof credits?.has_credits === "boolean" ? credits.has_credits : null,
					planType: strOrNull(rl.plan_type),
				});
			}

			if (!last) continue;
			const inputTokens = numOrNull(last.input_tokens);
			const outputTokens = numOrNull(last.output_tokens);
			if (inputTokens === null || outputTokens === null) continue;

			const cumInput = numOrNull(total?.input_tokens);
			const cumOutput = numOrNull(total?.output_tokens);
			if (cumInput !== null && cumOutput !== null) {
				const cumKey = `${cumInput}:${cumOutput}`;
				if (
					seenCumulativeKeys.has(cumKey) ||
					(cumInput === prevCumulativeInput && cumOutput === prevCumulativeOutput)
				) {
					skippedDuplicateFrames += 1;
					continue;
				}
				seenCumulativeKeys.add(cumKey);
				prevCumulativeInput = cumInput;
				prevCumulativeOutput = cumOutput;
			}

			const cachedInputTokens = numOrNull(last.cached_input_tokens) ?? 0;
			const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
			const cacheWriteInputTokens = numOrNull(last.cache_write_input_tokens);
			const reasoningOutputTokens = numOrNull(last.reasoning_output_tokens);
			const cacheReuseRatio = inputTokens > 0 ? round4(cachedInputTokens / inputTokens) : null;
			const observedInputDeltaFromPreviousCall =
				prevCallInput !== null ? inputTokens - prevCallInput : null;
			prevCallInput = inputTokens;

			perCallTokens.push({
				callIndex: perCallTokens.length + 1,
				timestamp,
				inputTokens,
				cachedInputTokens,
				uncachedInputTokens,
				cacheWriteInputTokens,
				outputTokens,
				reasoningOutputTokens,
				cacheReuseRatio,
				observedInputDeltaFromPreviousCall,
				cumulativeInputTokensAfterCall: cumInput,
				cumulativeOutputTokensAfterCall: cumOutput,
			});
			continue;
		}

		if (evType === "response_item" && payload) {
			const itemType = typeof payload.type === "string" ? payload.type : "";
			if (itemType === "message" && payload.role !== "assistant") {
				const content = Array.isArray(payload.content) ? payload.content : [];
				const text = content
					.map((c) => {
						const rec = asRecord(c);
						return typeof rec?.text === "string" ? rec.text : "";
					})
					.join("\n");
				if (!text) continue;
				sawAnyPromptItem = true;

				const isAgentsBlock = text.includes("# AGENTS.md instructions");
				const isSkillsBlock = text.includes("<skills_instructions>");
				const isDeveloper = payload.role === "developer" || payload.role === "system";

				if (isAgentsBlock) {
					loadedAgentsMdChars += text.length;
					totalPreambleChars += text.length;
				} else if (isSkillsBlock || isDeveloper) {
					if (isSkillsBlock) {
						loadedSkillsInstructionsChars += text.length;
						const refs = text.match(/SKILL\.md\)/g);
						loadedSkillRefsCount += refs ? refs.length : 0;
					}
					totalPreambleChars += text.length;
				} else if (payload.role === "user") {
					userTaskPromptChars += text.length;
				}

				if (text.includes("idu-pi:fleet")) loadedIduPiFleetInstructions = true;
				if (text.includes("engram-instructions") || text.includes("gentle-ai:engram-protocol")) {
					loadedEngramInstructions = true;
				}
			} else if (
				itemType === "custom_tool_call_output" ||
				itemType === "function_call_output"
			) {
				const outBlob = typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output ?? "");
				if (outBlob.includes("codex_apps")) {
					codexAppsObservedInOutputs = true;
				}
			}
		}
	}

	if (skippedDuplicateFrames > 0) {
		notes.push(
			`Deduplicated ${skippedDuplicateFrames} repeated cumulative token_count frame(s) to prevent double-counting.`,
		);
	}
	if (parseErrors > 0) {
		notes.push(`Skipped ${parseErrors} malformed JSONL line(s) in rollout.`);
	}

	const hasCalls = perCallTokens.length > 0;
	const sumInput = hasCalls ? perCallTokens.reduce((s, c) => s + c.inputTokens, 0) : null;
	const sumCached = hasCalls ? perCallTokens.reduce((s, c) => s + c.cachedInputTokens, 0) : null;
	const sumUncached = hasCalls ? perCallTokens.reduce((s, c) => s + c.uncachedInputTokens, 0) : null;
	const hasAnyCacheWrite = perCallTokens.some((c) => c.cacheWriteInputTokens !== null);
	const sumCacheWrite =
		hasCalls && hasAnyCacheWrite
			? perCallTokens.reduce((s, c) => s + (c.cacheWriteInputTokens ?? 0), 0)
			: null;
	const sumOutput = hasCalls ? perCallTokens.reduce((s, c) => s + c.outputTokens, 0) : null;
	const hasAnyReasoning = perCallTokens.some((c) => c.reasoningOutputTokens !== null);
	const sumReasoning =
		hasCalls && hasAnyReasoning
			? perCallTokens.reduce((s, c) => s + (c.reasoningOutputTokens ?? 0), 0)
			: null;

	// Codex inclusive semantics: inputTokens ALREADY includes cachedInputTokens!
	const grossTokens =
		sumInput !== null && sumOutput !== null
			? sumInput + (sumCacheWrite ?? 0) + sumOutput
			: null;
	const newTokens =
		sumUncached !== null && sumOutput !== null
			? sumUncached + (sumCacheWrite ?? 0) + sumOutput
			: null;
	const aggregateCacheReuseRatio =
		sumInput !== null && sumInput > 0 && sumCached !== null ? round4(sumCached / sumInput) : null;

	const firstCallCacheReuseRatio = hasCalls ? perCallTokens[0].cacheReuseRatio : null;
	const totalPromptChars = totalPreambleChars + userTaskPromptChars;
	const taskPromptShareRatio =
		totalPromptChars > 0 ? round4(userTaskPromptChars / totalPromptChars) : null;

	return {
		provenance: "codex_local_rollout_jsonl",
		sessionId,
		cliVersion,
		rolloutFileFound: true,
		internalModelCallsObserved: hasCalls ? perCallTokens.length : null,
		internalModelCallsCertainty: hasCalls ? "rollout_exact" : "rollout_not_present",
		perCallTokens,
		aggregatedTokens: {
			inputTokens: sumInput,
			cachedInputTokens: sumCached,
			uncachedInputTokens: sumUncached,
			cacheWriteInputTokens: sumCacheWrite,
			outputTokens: sumOutput,
			reasoningOutputTokens: sumReasoning,
			grossTokens,
			newTokens,
			aggregateCacheReuseRatio,
			semantics: "codex_inclusive",
		},
		firstCallCacheReuseRatio,
		firstCallCacheCertainty:
			firstCallCacheReuseRatio !== null ? "rollout_exact" : "rollout_not_present",
		effectivePolicies,
		effectiveContext: {
			totalPreambleChars,
			userTaskPromptChars,
			taskPromptShareRatio,
			loadedAgentsMdChars,
			loadedSkillsInstructionsChars,
			loadedSkillRefsCount,
			loadedIduPiFleetInstructions,
			loadedEngramInstructions,
			codexAppsObservedInOutputs,
			certainty: sawAnyPromptItem ? "rollout_observed_structural" : "rollout_not_present",
			rawContentStored: false,
		},
		rateLimitsTimeline,
		notes,
	};
}

/**
 * Convenience helper: locates and inspects the local rollout file for a Codex session
 * under `codexHome/sessions/`, returning `null` if not found or unreadable.
 */
export function inspectCodexRolloutForSession(
	codexHome: string,
	nativeSessionId: string,
): CodexRolloutTelemetrySummary | null {
	const filePath = findCodexRolloutFile(codexHome, nativeSessionId);
	if (!filePath) return null;
	try {
		return parseCodexRolloutJsonl(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}
