/**
 * PODA survival - what to do with the context before the next work unit.
 *
 * Three questions: how much of the live context is useful, how much the next
 * unit needs, and what it costs to keep, compact or rebuild it. The answer comes
 * from comparing the projected cost of each option for the whole next unit, so
 * there is no universal percentage: a 517k window may need a change early and a
 * small one may be fine until the end.
 *
 * Live context and accumulated tokens are different things: the first is what
 * the next request carries, the second is what the mission already paid.
 *
 * It only recommends. The controller decides, and the broker keeps the last word
 * on every request.
 */
import {
	PODA_ADMISSION_SAFETY_MARGIN_TOKENS,
	PODA_INPUT_TEMPLATE_OVERHEAD_TOKENS,
} from "../p07-5-context-administration.js";
import type { PodaContextProfile } from "./context-profiles.js";

export type PodaContextRecommendation =
	| "continue_session"
	| "reduce_context"
	| "compact"
	| "checkpoint_and_resume"
	| "recover_from_engram"
	| "adjust_effort_or_output"
	| "split_task"
	| "stop";

export interface PodaContextPart {
	readonly id: string;
	readonly tokens: number;
	readonly use: "mandatory" | "needed" | "redundant" | "unknown";
}

export interface PodaContextAssessmentInput {
	readonly profile: PodaContextProfile;
	/** Tokens of the latest request (input + cache read + cache write). Null when never observed. */
	readonly activeContextTokens: number | null;
	/** What fills the live context. Whatever is not explained counts as unknown. */
	readonly parts: readonly PodaContextPart[];
	/** Share of the live context that the provider served from its cache. */
	readonly cacheReuseRatio: number | null;
	readonly nextUnit: {
		readonly id: string;
		readonly requests: number;
		/** Tokens that each request adds to the context: tool results and new text. */
		readonly growthPerRequest: number;
		readonly outputPerRequest: number;
		/** Part of the output that goes to reasoning. Null when the endpoint does not say. */
		readonly reasoningPerRequest: number | null;
		/** Smallest output with which a request is still useful. */
		readonly minimumOutputPerRequest: number;
		readonly divisible: boolean;
	};
	readonly budget: {
		readonly maxGrossTokens: number;
		readonly maxNewTokens: number;
		readonly spentGrossTokens: number;
		readonly spentNewTokens: number;
		readonly reservedGrossTokens: number;
		readonly reservedNewTokens: number;
		readonly remainingRequests: number | null;
	};
	readonly freshSession: {
		/** Size of the first request with the checkpoint. Null when no checkpoint is ready. */
		readonly contextTokens: number | null;
		/** Instructions or facts that the checkpoint would lose. */
		readonly wouldLose: readonly string[];
	};
	/** Facts that the next unit needs and that are not in the context nor in the checkpoint. */
	readonly missingKnowledge: readonly string[];
	readonly engramAvailable: boolean;
	/** The authorization lets the controller choose a lower effort or output limit. */
	readonly effortOrOutputAdjustable: boolean;
}

export interface PodaContextOptionCost {
	readonly option: PodaContextRecommendation;
	readonly grossTokens: number;
	readonly newTokens: number;
	readonly peakContextTokens: number;
	readonly feasible: boolean;
	readonly reasons: readonly string[];
}

export interface PodaContextAssessment {
	readonly schemaVersion: 1;
	readonly authority: "recommendation_only";
	/** Each figure keeps its own name. Null is unknown, never zero. */
	readonly figures: {
		readonly advertisedContextTokens: number | null;
		readonly configuredContextTokens: number;
		readonly observedContextTokens: number | null;
		readonly activeContextTokens: number | null;
		readonly economicallyAdmissibleContextTokens: number;
		readonly accumulatedGrossTokens: number;
		readonly accumulatedNewTokens: number;
		readonly remainingGrossTokens: number;
		readonly remainingNewTokens: number;
		readonly outputLimitPerRequest: number;
		readonly reasoningPerRequest: number | null;
		readonly reusedCacheTokens: number | null;
		readonly redundantTokens: number;
		readonly neededForNextUnitTokens: number;
		readonly unexplainedTokens: number | null;
	};
	readonly recommendation: PodaContextRecommendation;
	/** Best option that this harness can run now, when the recommendation is not available in it. */
	readonly reasons: readonly string[];
	readonly options: readonly PodaContextOptionCost[];
	/** More resources would solve it. Only a human can grant them. */
	readonly resourceRequest: {
		readonly maxGrossTokens: number | null;
		readonly maxNewTokens: number | null;
		readonly configuredContextTokens: number | null;
		readonly evidence: string;
		readonly requiresHumanAuthorization: true;
	} | null;
}

interface Projection {
	readonly grossTokens: number;
	readonly newTokens: number;
	readonly peakContextTokens: number;
	/** Budget that must be free for the broker to admit every request. */
	readonly admissionGrossTokens: number;
	readonly admissionNewTokens: number;
}

/** Cost of `requests` requests that start with `context` tokens, `cached` of them already in the cache. */
function project(params: {
	readonly context: number;
	readonly cached: number;
	readonly reuse: number;
	readonly requests: number;
	readonly growth: number;
	readonly output: number;
	/** What the broker reserves for a request with this context. */
	readonly reserve: (context: number) => number;
}): Projection {
	let context = params.context;
	let cached = params.cached;
	let grossTokens = 0;
	let newTokens = 0;
	let peakContextTokens = 0;
	let admissionGrossTokens = 0;
	let admissionNewTokens = 0;
	for (let request = 0; request < params.requests; request += 1) {
		admissionGrossTokens = Math.max(admissionGrossTokens, grossTokens + params.reserve(context));
		admissionNewTokens = Math.max(admissionNewTokens, newTokens + params.reserve(context));
		grossTokens += context + params.output;
		newTokens += context - cached + params.output;
		peakContextTokens = Math.max(peakContextTokens, context + params.output);
		// The next request can reuse this one up to the observed ratio.
		cached = Math.floor(context * params.reuse);
		context += params.growth + params.output;
	}
	return { grossTokens, newTokens, peakContextTokens, admissionGrossTokens, admissionNewTokens };
}

export function assessPodaContext(input: PodaContextAssessmentInput): PodaContextAssessment {
	const { profile, nextUnit, budget } = input;
	const numbers = { ...nextUnit, ...budget, activeContextTokens: input.activeContextTokens, freshContextTokens: input.freshSession.contextTokens, cacheReuseRatio: input.cacheReuseRatio };
	for (const [name, value] of [...Object.entries(numbers), ...input.parts.map((part) => [part.id, part.tokens] as const)]) {
		if (typeof value === "number" && !(Number.isFinite(value) && value >= 0)) throw new Error(`${name} must be a number of zero or more`);
	}
	const sum = (use: PodaContextPart["use"]): number =>
		input.parts.filter((part) => part.use === use).reduce((total, part) => total + part.tokens, 0);
	const active = input.activeContextTokens;
	const explained = input.parts.reduce((total, part) => total + part.tokens, 0);
	const redundant = sum("redundant");
	const needed = sum("mandatory") + sum("needed");
	const reuse = Math.min(1, Math.max(0, input.cacheReuseRatio ?? 0));
	const remainingGross = budget.maxGrossTokens - budget.spentGrossTokens - budget.reservedGrossTokens;
	const remainingNew = budget.maxNewTokens - budget.spentNewTokens - budget.reservedNewTokens;
	const output = Math.min(nextUnit.outputPerRequest, profile.maxOutputTokensPerRequest);
	// The broker counts the whole input as new until the provider says otherwise.
	const fixedReserve =
		nextUnit.minimumOutputPerRequest + PODA_ADMISSION_SAFETY_MARGIN_TOKENS + PODA_INPUT_TEMPLATE_OVERHEAD_TOKENS;
	const reserve = (context: number): number => Math.ceil(context * profile.admissionTokensPerContextToken) + fixedReserve;
	const admissible = Math.max(
		0,
		Math.floor((Math.min(remainingGross, remainingNew) - fixedReserve) / profile.admissionTokensPerContextToken),
	);
	const window = profile.configuredContextTokens;

	const needs = new Map<PodaContextRecommendation, Projection>();
	const judge = (
		option: PodaContextRecommendation,
		cost: Projection,
		extra: readonly string[] = [],
		requests = nextUnit.requests,
	): PodaContextOptionCost => {
		const reasons = [...extra];
		if (cost.peakContextTokens > window) reasons.push(`it needs ${cost.peakContextTokens} tokens of a window of ${window}`);
		if (cost.grossTokens > remainingGross) reasons.push(`it needs ${cost.grossTokens} gross tokens and ${remainingGross} are left`);
		if (cost.newTokens > remainingNew) reasons.push(`it needs ${cost.newTokens} new tokens and ${remainingNew} are left`);
		if (cost.admissionGrossTokens > remainingGross || cost.admissionNewTokens > remainingNew) {
			reasons.push("the broker would not admit every request: it reserves one token per byte");
		}
		if (budget.remainingRequests !== null && requests > budget.remainingRequests) {
			reasons.push(`it needs ${requests} requests and ${budget.remainingRequests} are left`);
		}
		const { admissionGrossTokens: _gross, admissionNewTokens: _new, ...figures } = cost;
		needs.set(option, cost);
		return { option, ...figures, feasible: reasons.length === 0, reasons };
	};
	const run = (context: number, cached: number, requests = nextUnit.requests, perRequest = output): Projection =>
		project({ context, cached, reuse, requests, growth: nextUnit.growthPerRequest, output: perRequest, reserve });

	const options: PodaContextOptionCost[] = [];
	const lost = input.freshSession.wouldLose.map((item) => `it would lose: ${item}`);
	if (active !== null) {
		options.push(judge("continue_session", run(active, Math.floor(active * reuse))));
		if (redundant > 0 && input.freshSession.contextTokens !== null) {
			// Without its redundant part the prefix changes, so the cache starts again.
			options.push(judge("reduce_context", run(Math.max(needed, active - redundant), 0), lost));
		}
		const { compaction } = profile;
		const summary = compaction.summaryOutputTokens;
		const kept = summary === null ? null : Math.min(active, summary + compaction.keepRecentTokens);
		if (compaction.control !== "none" && kept !== null && summary !== null) {
			const after = run(kept, 0);
			options.push(
				judge(
					"compact",
					{
						// One more model call that reads everything without cache.
						grossTokens: after.grossTokens + active + summary,
						newTokens: after.newTokens + active + summary,
						peakContextTokens: after.peakContextTokens,
						admissionGrossTokens: Math.max(reserve(active), after.admissionGrossTokens + active + summary),
						admissionNewTokens: Math.max(reserve(active), after.admissionNewTokens + active + summary),
					},
					compaction.control === "on_request" ? [] : ["this harness compacts only by itself"],
					nextUnit.requests + 1,
				),
			);
		}
	}
	if (input.freshSession.contextTokens !== null) {
		options.push(judge("checkpoint_and_resume", run(input.freshSession.contextTokens, 0), lost));
	}

	const figures: PodaContextAssessment["figures"] = {
		advertisedContextTokens: profile.advertisedContextTokens,
		configuredContextTokens: window,
		observedContextTokens: profile.observedContextTokens,
		activeContextTokens: active,
		economicallyAdmissibleContextTokens: Math.min(admissible, window),
		accumulatedGrossTokens: budget.spentGrossTokens,
		accumulatedNewTokens: budget.spentNewTokens,
		remainingGrossTokens: remainingGross,
		remainingNewTokens: remainingNew,
		outputLimitPerRequest: profile.maxOutputTokensPerRequest,
		reasoningPerRequest: nextUnit.reasoningPerRequest,
		reusedCacheTokens: active === null || input.cacheReuseRatio === null ? null : Math.floor(active * reuse),
		redundantTokens: redundant,
		neededForNextUnitTokens: needed + nextUnit.requests * (nextUnit.growthPerRequest + output),
		unexplainedTokens: active === null ? null : Math.max(0, active - explained),
	};
	const answer = (
		recommendation: PodaContextRecommendation,
		reasons: readonly string[],
		resourceRequest: PodaContextAssessment["resourceRequest"] = null,
	): PodaContextAssessment => ({
		schemaVersion: 1,
		authority: "recommendation_only",
		figures,
		recommendation,
		reasons,
		options,
		resourceRequest,
	});

	if (input.missingKnowledge.length > 0) {
		return input.engramAvailable
			? answer("recover_from_engram", [`the next unit needs: ${input.missingKnowledge.join("; ")}`])
			: answer("stop", [
					`the next unit needs: ${input.missingKnowledge.join("; ")}`,
					"Engram is not available and neither the context nor the checkpoint has it",
				]);
	}

	// Gross and new tokens have their own caps: compare the share of what is left of each.
	const share = (option: PodaContextOptionCost): number =>
		Math.max(option.grossTokens / Math.max(1, remainingGross), option.newTokens / Math.max(1, remainingNew));
	const feasible = options.filter((option) => option.feasible).sort((a, b) => share(a) - share(b));
	const stay = feasible.find((option) => option.option === "continue_session");
	const best = feasible[0];
	if (best && stay) {
		const saving = (1 - share(best) / share(stay)) * 100;
		if (best === stay || saving < profile.minSavingPct) {
			return answer("continue_session", [
				best === stay
					? "keeping the session is the cheapest option for the next unit"
					: `${best.option} saves ${saving.toFixed(0)}%, less than the ${profile.minSavingPct}% that justifies losing the cache and the live detail`,
			]);
		}
		return answer(best.option, [`it saves ${saving.toFixed(0)}% of the next unit against keeping the session`]);
	}
	if (best) {
		return answer(best.option, [
			active === null
				? "the live context was never observed, so keeping the session cannot be judged"
				: `the session cannot continue: ${options.find((option) => option.option === "continue_session")?.reasons.join("; ")}`,
		]);
	}

	const start = input.freshSession.contextTokens !== null && input.freshSession.wouldLose.length === 0
		? Math.min(input.freshSession.contextTokens, active ?? Number.POSITIVE_INFINITY)
		: active;
	if (start !== null) {
		const cached = start === active ? Math.floor(start * reuse) : 0;
		const leanOutput = Math.max(nextUnit.minimumOutputPerRequest, output - (nextUnit.reasoningPerRequest ?? 0));
		if (input.effortOrOutputAdjustable && leanOutput < output) {
			const lean = judge("adjust_effort_or_output", run(start, cached, nextUnit.requests, leanOutput));
			options.push(lean);
			if (lean.feasible) return answer("adjust_effort_or_output", [`with ${leanOutput} output tokens per request the unit fits`]);
		}
		if (nextUnit.divisible && nextUnit.requests > 1) {
			for (let requests = nextUnit.requests - 1; requests >= 1; requests -= 1) {
				const part = judge("split_task", run(start, cached, requests), [], requests);
				if (!part.feasible) continue;
				options.push(part);
				return answer("split_task", [`${requests} of the ${nextUnit.requests} requests fit now; the rest needs its own budget`]);
			}
		}
	}

	// Nothing fits. If the work itself is larger than what was given, say how much is missing.
	const cheapest = options
		.filter((option) => option.option === "continue_session" || option.option === "checkpoint_and_resume")
		.sort((a, b) => a.newTokens - b.newTokens)[0];
	const missing = (need: number, left: number, cap: number): number | null => (need > left ? cap + Math.ceil(need - left) : null);
	const projection = cheapest ? needs.get(cheapest.option)! : null;
	const request = cheapest && projection
		? {
				maxGrossTokens: missing(Math.max(projection.grossTokens, projection.admissionGrossTokens), remainingGross, budget.maxGrossTokens),
				maxNewTokens: missing(Math.max(projection.newTokens, projection.admissionNewTokens), remainingNew, budget.maxNewTokens),
				configuredContextTokens:
					cheapest.peakContextTokens > window &&
					(profile.advertisedContextTokens === null || cheapest.peakContextTokens <= profile.advertisedContextTokens)
						? cheapest.peakContextTokens
						: null,
				evidence: `the cheapest way to do ${nextUnit.id} (${cheapest.option}) costs ${cheapest.grossTokens} gross and ${cheapest.newTokens} new tokens`,
				requiresHumanAuthorization: true as const,
			}
		: null;
	const useful = request && (request.maxGrossTokens ?? request.maxNewTokens ?? request.configuredContextTokens) !== null ? request : null;
	return answer(
		"stop",
		["no option can finish the next unit within the authorized limits", ...(useful ? ["the allocation is too small for this unit; a larger one needs the operator"] : [])],
		useful,
	);
}
