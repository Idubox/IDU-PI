/**
 * PODA survival - which authorized destination should finish the mission.
 *
 * The router only recommends. It never opens a session, holds a credential or
 * widens an authorization. Without a multi-provider contract the mission has
 * one provider, as always, and the only answers are stay, wait or stop.
 *
 * The same alias at two providers is the same nominal model, not the same
 * revision: what was requested and what was observed are kept apart.
 */
import { createHash } from "node:crypto";
import type { DataClass } from "../../routing-advisor.js";
import {
	podaProviderTargetKey,
	type PodaProviderFailureKind,
	type PodaProviderHealthView,
	type PodaProviderTarget,
} from "./provider-health.js";
import type { PodaQuotaState } from "./quota-state.js";
import { isPodaTime } from "./survival-ledger.js";

export const PODA_DESTINATION_RELATIONS = Object.freeze([
	"same_model_verified_revision",
	"same_model_unverified_revision",
	"equivalent_model",
	"other_compatible_model",
] as const);
export type PodaDestinationRelation = (typeof PODA_DESTINATION_RELATIONS)[number];

export interface PodaModelIdentity {
	readonly provider: string;
	readonly model: string;
	/** Only from evidence. Null means unknown. */
	readonly revision: string | null;
}

export interface PodaAuthorizedDestination {
	readonly id: string;
	readonly target: PodaProviderTarget;
	readonly maxGrossTokens: number;
	readonly maxNewTokens: number;
	readonly maxAdditionalUsd: number;
	readonly maxDataClass: DataClass;
}

/** The operator authorizes this exact set. A destination outside it does not exist for the router. */
export interface PodaMultiProviderContract {
	readonly schemaVersion: 1;
	readonly mode: "multi_provider";
	readonly contractId: string;
	readonly missionId: string;
	readonly authorizationReference: string;
	readonly destinations: readonly PodaAuthorizedDestination[];
	/** One ledger for the mission, whoever answers. */
	readonly maxGrossTokens: number;
	readonly maxNewTokens: number;
	readonly maxAdditionalUsd: number;
	readonly maxMigrations: number;
	/** Applies while the current destination still answers. `maxMigrations` is the limit in every case. */
	readonly minSecondsBetweenMigrations: number;
	readonly relationOrder: readonly PodaDestinationRelation[];
	/** True only when the mission cannot accept another reasoning effort. */
	readonly effortMustMatch: boolean;
}

const DATA_RANK: Record<DataClass, number> = { D0: 0, D1: 1, D2: 2, D3: 3 };
const positive = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) > 0;

export function validatePodaMultiProviderContract(contract: PodaMultiProviderContract): string[] {
	const reasons: string[] = [];
	if (contract.schemaVersion !== 1 || contract.mode !== "multi_provider") reasons.push("unknown contract version or mode");
	for (const field of ["contractId", "missionId", "authorizationReference"] as const) {
		if (!contract[field]?.trim()) reasons.push(`${field} is missing`);
	}
	if (!positive(contract.maxGrossTokens) || !positive(contract.maxNewTokens)) reasons.push("mission caps must be positive integers");
	if (contract.maxAdditionalUsd !== 0) reasons.push("additional spend must be 0");
	if (!Number.isSafeInteger(contract.maxMigrations) || contract.maxMigrations < 0) reasons.push("maxMigrations must be zero or more");
	if (!Number.isFinite(contract.minSecondsBetweenMigrations) || contract.minSecondsBetweenMigrations < 0) {
		reasons.push("minSecondsBetweenMigrations must be zero or more");
	}
	if (
		contract.relationOrder.length === 0 ||
		new Set(contract.relationOrder).size !== contract.relationOrder.length ||
		contract.relationOrder.some((relation) => !PODA_DESTINATION_RELATIONS.includes(relation))
	) {
		reasons.push("relationOrder must list known relations once");
	}
	const ids = new Set<string>();
	const keys = new Set<string>();
	for (const destination of contract.destinations) {
		const key = podaProviderTargetKey(destination.target);
		if (!destination.id.trim() || ids.has(destination.id) || keys.has(key)) reasons.push(`destination ${destination.id || "?"} is repeated or has no id`);
		ids.add(destination.id);
		keys.add(key);
		for (const field of ["provider", "account", "endpoint", "model", "harness"] as const) {
			if (!destination.target[field]?.trim()) reasons.push(`destination ${destination.id}: ${field} is missing`);
		}
		if (!positive(destination.maxGrossTokens) || !positive(destination.maxNewTokens)) reasons.push(`destination ${destination.id}: caps must be positive integers`);
		if (destination.maxAdditionalUsd !== 0) reasons.push(`destination ${destination.id}: additional spend must be 0`);
		if (!(destination.maxDataClass in DATA_RANK)) reasons.push(`destination ${destination.id}: unknown data class`);
	}
	if (contract.destinations.length === 0) reasons.push("a contract needs at least one destination");
	return reasons;
}

/** Binds the operator's authorization to these exact destinations and limits. */
export function podaMultiProviderContractSha256(contract: PodaMultiProviderContract): string {
	const canonical = (value: unknown): unknown =>
		Array.isArray(value)
			? value.map(canonical)
			: value && typeof value === "object"
				? Object.fromEntries(
						Object.entries(value)
							.sort(([a], [b]) => (a < b ? -1 : 1))
							.map(([key, entry]) => [key, canonical(entry)]),
					)
				: value;
	return createHash("sha256").update(JSON.stringify(canonical(contract))).digest("hex");
}

export interface PodaDestinationCapabilities {
	readonly tools: readonly string[];
	readonly toolCallFormat: string;
	readonly streaming: boolean;
	readonly contextWindowTokens: number | null;
	readonly efforts: readonly string[];
	/** Models that were measured as equivalent for this class of task. */
	readonly equivalentTo: readonly string[];
	/** Verified passes over runs of the same class. Null without history. */
	readonly historicalQuality: number | null;
}

export interface PodaDestinationStatus {
	readonly destinationId: string;
	readonly health: PodaProviderHealthView;
	readonly quota: PodaQuotaState | null;
	/** Our side has a working credential for it. The credential itself never gets here. */
	readonly credentialReady: boolean;
	readonly observedIdentity: PodaModelIdentity | null;
	readonly capabilities: PodaDestinationCapabilities;
	/** Speed to expect when its health has no samples. */
	readonly expectedTokensPerSecond: number | null;
	readonly spentGrossTokens: number;
	readonly spentNewTokens: number;
	/** API-equivalent price of the remaining work. A comparison, not an invoice. */
	readonly remainingWorkUsdEq: number | null;
}

export interface PodaRouterNeeds {
	readonly dataClass: DataClass;
	readonly requiredTools: readonly string[];
	readonly toolCallFormat: string;
	readonly needsStreaming: boolean;
	readonly minContextTokens: number;
	readonly minQuality: number;
	readonly effort: string | null;
	/** Output tokens that the mission still has to write. */
	readonly remainingOutputTokens: number;
	/** First request of a new session: checkpoint, instructions and files, all without cache. */
	readonly rebuildNewTokens: number;
	readonly nextUnitGrossTokens: number;
	readonly nextUnitNewTokens: number;
	readonly deadlineAt: string | null;
}

export interface PodaRouterPolicy {
	/** Time a migration must save over staying, as a share of staying. */
	readonly minTimeGainPct: number;
	/** Fixed cost of moving: checkpoint, checks and a new session. */
	readonly migrationSeconds: number;
	readonly maxWaitSeconds: number;
	readonly provenance: string;
}

export const PODA_DEFAULT_ROUTER_POLICY: PodaRouterPolicy = Object.freeze({
	minTimeGainPct: 30,
	migrationSeconds: 30,
	maxWaitSeconds: 1800,
	provenance: "initial engineering values, checked only with simulated providers",
});

export interface PodaRouterInput {
	readonly missionId: string;
	readonly now: string;
	readonly current: PodaProviderTarget;
	/** Null keeps the single-provider policy. */
	readonly contract: PodaMultiProviderContract | null;
	/** Digest that the operator authorized. It must match the contract. */
	readonly authorizedContractSha256: string | null;
	/** Last problem of the current request, if any. */
	readonly trigger: PodaProviderFailureKind;
	readonly requestedIdentity: PodaModelIdentity;
	readonly statuses: readonly PodaDestinationStatus[];
	readonly currentHealth: PodaProviderHealthView;
	readonly currentQuota: PodaQuotaState | null;
	readonly needs: PodaRouterNeeds;
	readonly spentGrossTokens: number;
	readonly spentNewTokens: number;
	readonly migrations: readonly { readonly at: string }[];
	readonly policy: PodaRouterPolicy;
}

export interface PodaRouterDecision {
	readonly schemaVersion: 1;
	readonly authority: "recommendation_only";
	readonly action: "stay" | "migrate" | "wait" | "stop";
	readonly destinationId: string | null;
	readonly target: PodaProviderTarget | null;
	readonly relation: PodaDestinationRelation | null;
	readonly requestedIdentity: PodaModelIdentity;
	readonly observedIdentity: PodaModelIdentity | null;
	/** Effort that the new session would use, and whether it changed. */
	readonly effort: { readonly value: string | null; readonly changed: boolean } | null;
	readonly waitUntil: string | null;
	readonly stayingSeconds: number | null;
	readonly migratingSeconds: number | null;
	readonly rebuildNewTokens: number | null;
	readonly reasons: readonly string[];
	readonly rejected: readonly { readonly destinationId: string; readonly reasons: readonly string[] }[];
}

/** A revision counts only when both sides were observed for the same model. */
export function relatePodaModels(params: {
	readonly from: PodaModelIdentity;
	readonly toModel: string;
	readonly toObserved: PodaModelIdentity | null;
	readonly equivalentTo: readonly string[];
}): PodaDestinationRelation {
	const base = (model: string): string => model.slice(model.lastIndexOf("/") + 1).toLowerCase();
	if (base(params.from.model) === base(params.toModel)) {
		const { from, toObserved } = params;
		return from.revision !== null && toObserved?.revision === from.revision && base(toObserved.model) === base(from.model)
			? "same_model_verified_revision"
			: "same_model_unverified_revision";
	}
	return params.equivalentTo.some((model) => base(model) === base(params.from.model))
		? "equivalent_model"
		: "other_compatible_model";
}

const secondsOf = (tokens: number, tokensPerSecond: number | null): number | null =>
	tokensPerSecond !== null && tokensPerSecond > 0 ? tokens / tokensPerSecond : null;

export function decidePodaProviderRoute(input: PodaRouterInput): PodaRouterDecision {
	const { needs, policy, contract } = input;
	const now = Date.parse(input.now);
	const currentKey = podaProviderTargetKey(input.current);
	const rejected: { destinationId: string; reasons: readonly string[] }[] = [];
	const staying = secondsOf(
		needs.remainingOutputTokens,
		input.currentHealth.recentTokensPerSecond ?? input.currentHealth.referenceTokensPerSecond,
	);
	const decide = (
		action: PodaRouterDecision["action"],
		reasons: readonly string[],
		rest: Partial<PodaRouterDecision> = {},
	): PodaRouterDecision => ({
		schemaVersion: 1,
		authority: "recommendation_only",
		action,
		destinationId: null,
		target: null,
		relation: null,
		requestedIdentity: input.requestedIdentity,
		observedIdentity: null,
		effort: null,
		waitUntil: null,
		stayingSeconds: staying,
		migratingSeconds: null,
		rebuildNewTokens: null,
		reasons,
		rejected,
		...rest,
	});

	const times = [
		input.now,
		needs.deadlineAt,
		...input.migrations.map((migration) => migration.at),
		input.currentHealth.retryAt,
		...(input.currentQuota?.windows.map((window) => window.resetsAt) ?? []),
	];
	if (times.some((time) => time !== null && !isPodaTime(time))) return decide("stop", ["a time of the request is not valid"]);
	// Another provider must never be a way around our own limits.
	if (input.trigger === "internal_rejection") {
		return decide("stop", ["the broker of PODA refused the request; a migration would avoid an authorized limit"]);
	}
	if (input.trigger === "cancelled") return decide("stop", ["the operator cancelled the work"]);
	if (input.trigger === "local_problem") return decide("stay", ["the problem is on this computer, not at the provider"]);

	const spentWindows = input.currentQuota?.windows.filter((window) => window.blocks && window.state !== "unknown") ?? [];
	const currentQuotaSpent = spentWindows.length > 0;
	// Reading the quota again is cheaper than moving, and sending without it would be a guess.
	if (input.currentQuota && !input.currentQuota.admissible && !currentQuotaSpent) {
		return decide("stop", ["the quota of the current account is not known: read it again before sending", ...input.currentQuota.reasons]);
	}
	const currentWorks =
		input.currentHealth.admitsRequest && !currentQuotaSpent && input.trigger !== "parameter_incompatible";
	const needsAlternative = !currentWorks || input.currentHealth.status === "degraded";
	if (!needsAlternative) return decide("stay", ["the current provider can continue"]);

	const problem = !input.currentHealth.admitsRequest
		? `the current provider is ${input.currentHealth.status}`
		: currentQuotaSpent
			? "the quota of the current account reached its reserve"
			: input.trigger === "parameter_incompatible"
				? "the current provider refused the parameters of the request"
				: "the current provider is degraded";

	// Every closed door must open: the latest one decides. One without a date blocks the wait.
	const doors = [
		...(input.currentHealth.admitsRequest ? [] : [input.currentHealth.retryAt]),
		...spentWindows.map((window) => window.resetsAt),
	];
	const opensAt =
		doors.length === 0 || doors.some((time) => time === null) ? Number.NaN : Math.max(...doors.map((time) => Date.parse(time!)));
	const deadlineMs = needs.deadlineAt ? Date.parse(needs.deadlineAt) : Number.POSITIVE_INFINITY;
	const waitAtMost = (seconds: number, why: string): PodaRouterDecision | null =>
		Number.isFinite(opensAt) && opensAt - now <= seconds * 1000 && opensAt + (staying ?? 0) * 1000 < deadlineMs
			? decide("wait", [problem, why], { waitUntil: new Date(Math.max(opensAt, now)).toISOString() })
			: null;
	const fallback = (why: string): PodaRouterDecision =>
		currentWorks
			? decide("stay", [problem, why, "the current provider still answers"])
			: (waitAtMost(policy.maxWaitSeconds, why) ??
				decide("stop", [problem, why, "no wait fits the limits of the mission: keep the work and stop"]));
	const shortWait = currentWorks ? null : waitAtMost(policy.migrationSeconds, "it opens again before a migration would finish");
	if (shortWait) return shortWait;

	if (contract === null) return fallback("the mission has one authorized provider");
	const contractProblems = validatePodaMultiProviderContract(contract);
	if (contract.missionId !== input.missionId) contractProblems.push("the contract belongs to another mission");
	if (podaMultiProviderContractSha256(contract) !== input.authorizedContractSha256) {
		contractProblems.push("the contract is not the one the operator authorized");
	}
	if (contractProblems.length > 0) return fallback(`the multi-provider contract is not valid: ${contractProblems.join("; ")}`);
	if (input.migrations.length >= contract.maxMigrations) return fallback(`the ${contract.maxMigrations} authorized migrations were used`);
	const lastMigration = input.migrations.at(-1);
	if (currentWorks && lastMigration && now - Date.parse(lastMigration.at) < contract.minSecondsBetweenMigrations * 1000) {
		return fallback("the last migration is too recent to judge it");
	}

	const candidates = contract.destinations.flatMap((destination) => {
		if (podaProviderTargetKey(destination.target) === currentKey) return [];
		const status = input.statuses.find((entry) => entry.destinationId === destination.id);
		const reasons: string[] = [];
		if (!status) {
			rejected.push({ destinationId: destination.id, reasons: ["its state is unknown"] });
			return [];
		}
		const { capabilities, health, quota } = status;
		const relation = relatePodaModels({
			from: input.requestedIdentity,
			toModel: destination.target.model,
			toObserved: status.observedIdentity,
			equivalentTo: capabilities.equivalentTo,
		});
		if (!contract.relationOrder.includes(relation)) reasons.push(`the contract does not accept ${relation}`);
		// Written as a negation so an unknown class is refused too.
		if (!(DATA_RANK[needs.dataClass] <= DATA_RANK[destination.maxDataClass])) {
			reasons.push(`it may see ${destination.maxDataClass} and the mission has ${needs.dataClass}`);
		}
		if (!status.credentialReady) reasons.push("its own credential is not ready");
		if (!health.admitsRequest) reasons.push(`it is ${health.status}`);
		else if (health.status === "degraded") reasons.push("it is degraded too");
		const missing = needs.requiredTools.filter((tool) => !capabilities.tools.includes(tool));
		if (missing.length > 0) reasons.push(`it lacks tools: ${missing.join(", ")}`);
		if (capabilities.toolCallFormat !== needs.toolCallFormat) reasons.push(`its tool-call format is ${capabilities.toolCallFormat}`);
		if (needs.needsStreaming && !capabilities.streaming) reasons.push("it has no streaming");
		if (capabilities.contextWindowTokens === null || capabilities.contextWindowTokens < needs.minContextTokens) {
			reasons.push(`its context is ${capabilities.contextWindowTokens ?? "unknown"} and ${needs.minContextTokens} are needed`);
		}
		if (capabilities.historicalQuality !== null && capabilities.historicalQuality < needs.minQuality) {
			reasons.push(`its verified quality is ${capabilities.historicalQuality}`);
		}
		if (quota && !quota.admissible) reasons.push(`its quota does not admit the work: ${quota.reasons.join("; ")}`);
		const gross = needs.rebuildNewTokens + needs.nextUnitGrossTokens;
		const fresh = needs.rebuildNewTokens + needs.nextUnitNewTokens;
		if (
			input.spentGrossTokens + gross > contract.maxGrossTokens ||
			input.spentNewTokens + fresh > contract.maxNewTokens
		) {
			reasons.push("rebuilding the context and one unit do not fit the budget of the mission");
		}
		if (
			status.spentGrossTokens + gross > destination.maxGrossTokens ||
			status.spentNewTokens + fresh > destination.maxNewTokens
		) {
			reasons.push("rebuilding the context and one unit do not fit the cap of this destination");
		}
		// The effort is part of what the operator authorized, so it is not chosen here.
		const { effort } = destination.target;
		if (effort !== null && !capabilities.efforts.includes(effort)) reasons.push(`it does not accept its authorized effort ${effort}`);
		if (contract.effortMustMatch && effort !== needs.effort) reasons.push(`the mission needs the effort ${needs.effort} and this destination has ${effort}`);
		if (reasons.length > 0) {
			rejected.push({ destinationId: destination.id, reasons });
			return [];
		}
		const writing = secondsOf(
			needs.remainingOutputTokens,
			health.recentTokensPerSecond ?? health.referenceTokensPerSecond ?? status.expectedTokensPerSecond,
		);
		const seconds = writing === null ? null : policy.migrationSeconds + writing;
		if (seconds !== null && now + seconds * 1000 > deadlineMs) {
			rejected.push({ destinationId: destination.id, reasons: ["it cannot finish before the deadline"] });
			return [];
		}
		return [{ destination, status, relation, seconds }];
	});

	const HEALTH_RANK: Partial<Record<PodaProviderHealthView["status"], number>> = { healthy: 0, recovered: 1, unknown: 2, half_open: 3 };
	const quotaRank = (quota: PodaQuotaState | null): number => (quota?.confidence === "known" ? 0 : 1);
	// Short windows always lose what is not used. Only the longest one says that quota is really wasted.
	const expiring = (quota: PodaQuotaState | null): number => quota?.windows.at(-1)?.expiringPct ?? 0;
	const unknownLast = (value: number | null): number => value ?? Number.POSITIVE_INFINITY;
	const compare = (a: number, b: number): number => (a === b ? 0 : a < b ? -1 : 1);
	candidates.sort(
		(a, b) =>
			contract.relationOrder.indexOf(a.relation) - contract.relationOrder.indexOf(b.relation) ||
			quotaRank(a.status.quota) - quotaRank(b.status.quota) ||
			(HEALTH_RANK[a.status.health.status] ?? 9) - (HEALTH_RANK[b.status.health.status] ?? 9) ||
			compare(unknownLast(a.seconds), unknownLast(b.seconds)) ||
			compare(unknownLast(a.status.remainingWorkUsdEq), unknownLast(b.status.remainingWorkUsdEq)) ||
			// Everything else equal, use first what is lost at the next renewal.
			expiring(b.status.quota) - expiring(a.status.quota) ||
			compare(Number(a.destination.id > b.destination.id), 0),
	);
	const best = currentWorks
		? candidates.find(
				(candidate) =>
					staying !== null &&
					candidate.seconds !== null &&
					candidate.seconds <= staying * (1 - policy.minTimeGainPct / 100),
			)
		: candidates[0];
	if (!best) {
		return fallback(
			candidates.length > 0
				? `no alternative saves ${policy.minTimeGainPct}% of the remaining time after its own cost`
				: "no authorized alternative can take the work",
		);
	}
	const { effort } = best.destination.target;
	const changed = effort !== needs.effort;
	return decide(
		"migrate",
		[
			problem,
			`${best.destination.id} is the first option of the contract that can finish (${best.relation})`,
			"the new session starts without cache and receives only the checkpoint",
			...(changed ? [`the effort changes from ${needs.effort ?? "none"} to ${effort ?? "the default of the destination"}`] : []),
		],
		{
			destinationId: best.destination.id,
			target: best.destination.target,
			relation: best.relation,
			observedIdentity: best.status.observedIdentity,
			effort: { value: effort, changed },
			migratingSeconds: best.seconds,
			rebuildNewTokens: needs.rebuildNewTokens,
		},
	);
}
