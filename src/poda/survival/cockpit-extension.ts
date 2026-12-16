/**
 * PODA Cockpit - contract of the survival panel. Contract only: there is no
 * interface here, and the observer must be built by PODA itself.
 *
 * It has its own name and version and lives apart from `poda-observer-contract.ts`,
 * whose version 1 is what the first incremental mission is authorized with. A
 * renderer that does not know this extension ignores it.
 */
import type { PodaObserverKnown } from "../poda-observer-contract.js";
import type { PodaContextAssessment } from "./context-assessment.js";
import { podaProviderTargetKey, type PodaProviderHealthView } from "./provider-health.js";
import type { PodaDestinationRelation, PodaModelIdentity, PodaRouterDecision } from "./provider-router.js";
import type { PodaProviderTarget } from "./provider-health.js";
import type { PodaQuotaState } from "./quota-state.js";

export const PODA_COCKPIT_EXTENSION_ID = "poda-cockpit-survival" as const;
export const PODA_COCKPIT_EXTENSION_VERSION = 1 as const;

/** Compact line first; the rest opens on request. */
export const PODA_COCKPIT_EXTENSION_SECTIONS = Object.freeze([
	"provider-now",
	"provider-health",
	"quota-windows",
	"context-plan",
	"cerebelo-next",
	"continuity",
	"provider-alerts",
] as const);

type Known<T> = PodaObserverKnown<T>;

export interface PodaCockpitAgentView {
	readonly agentId: string;
	/** One line that a person can read without opening anything. */
	readonly headline: string;
	readonly provider: Known<string>;
	readonly requestedModel: string;
	readonly observedModel: Known<string>;
	readonly observedRevision: Known<string>;
	readonly requestedEffort: Known<string>;
	readonly observedEffort: Known<string>;
	readonly health: {
		readonly status: PodaProviderHealthView["status"];
		readonly tokensPerSecond: Known<number>;
		readonly referenceTokensPerSecond: Known<number>;
		readonly timeToFirstTokenMs: Known<number>;
		readonly retryAt: Known<string>;
	};
	readonly quota: readonly {
		readonly windowId: string;
		readonly remainingPct: Known<number>;
		readonly reservePct: number;
		readonly resetsAt: Known<string>;
		readonly reserveReachedAt: Known<string>;
	}[];
	readonly context: {
		readonly activeTokens: Known<number>;
		readonly economicallyAdmissibleTokens: Known<number>;
		readonly nextUnitTokens: Known<number>;
		readonly recommendation: Known<string>;
	};
	readonly budget: { readonly remainingGrossTokens: Known<number>; readonly remainingNewTokens: Known<number> };
}

export interface PodaCockpitMigrationView {
	readonly at: string;
	readonly from: string;
	readonly to: string;
	readonly relation: PodaDestinationRelation;
	readonly reason: string;
	readonly rebuildNewTokens: number;
	readonly recoveredUnits: number;
}

export interface PodaCockpitExtensionView {
	readonly extension: typeof PODA_COCKPIT_EXTENSION_ID;
	readonly extensionVersion: typeof PODA_COCKPIT_EXTENSION_VERSION;
	readonly missionId: string;
	readonly agents: readonly PodaCockpitAgentView[];
	readonly nextDecision: {
		readonly action: PodaRouterDecision["action"];
		readonly destinationId: Known<string>;
		readonly reasons: readonly string[];
		readonly alternativesRefused: PodaRouterDecision["rejected"];
		readonly executed: false;
	} | null;
	readonly checkpoints: readonly { readonly at: string; readonly trigger: string; readonly sha256: string }[];
	readonly compactions: readonly { readonly at: string; readonly by: "harness" | "controller" }[];
	readonly migrations: readonly PodaCockpitMigrationView[];
	readonly alerts: readonly string[];
	readonly inferenceConsumedByObserver: false;
}

const known = <T>(value: T | null | undefined): Known<T> =>
	value === null || value === undefined ? { known: false, value: null } : { known: true, value };

export function buildPodaCockpitExtension(params: {
	readonly missionId: string;
	readonly agents: readonly {
		readonly agentId: string;
		readonly target: PodaProviderTarget;
		readonly requestedIdentity: PodaModelIdentity;
		readonly observedIdentity: PodaModelIdentity | null;
		readonly observedEffort: string | null;
		readonly health: PodaProviderHealthView;
		readonly quota: PodaQuotaState | null;
		readonly context: PodaContextAssessment | null;
	}[];
	readonly decision: PodaRouterDecision | null;
	readonly checkpoints?: PodaCockpitExtensionView["checkpoints"];
	readonly compactions?: PodaCockpitExtensionView["compactions"];
	readonly migrations?: readonly PodaCockpitMigrationView[];
}): PodaCockpitExtensionView {
	const alerts: string[] = [];
	const agents = params.agents.map((agent): PodaCockpitAgentView => {
		const { health, quota, context } = agent;
		if (!health.admitsRequest || health.status === "degraded") alerts.push(`${agent.agentId}: ${agent.target.provider} is ${health.status}`);
		for (const window of quota?.windows ?? []) {
			if (window.state !== "ok") alerts.push(`${agent.agentId}: quota ${window.id} is ${window.state}`);
			else if (window.reserveReachedAt) alerts.push(`${agent.agentId}: quota ${window.id} reaches its reserve at ${window.reserveReachedAt}`);
		}
		if (context?.resourceRequest) alerts.push(`${agent.agentId}: the next unit needs a larger budget, which only the operator can grant`);
		const speed = health.recentTokensPerSecond;
		return {
			agentId: agent.agentId,
			headline: [
				`${agent.target.provider} ${agent.requestedIdentity.model}`,
				health.status,
				speed === null ? "speed unknown" : `${Math.round(speed)} tok/s`,
				context ? `next: ${context.recommendation}` : "next: unknown",
			].join(" | "),
			provider: known(agent.observedIdentity?.provider),
			requestedModel: agent.requestedIdentity.model,
			observedModel: known(agent.observedIdentity?.model),
			observedRevision: known(agent.observedIdentity?.revision),
			requestedEffort: known(agent.target.effort),
			observedEffort: known(agent.observedEffort),
			health: {
				status: health.status,
				tokensPerSecond: known(speed),
				referenceTokensPerSecond: known(health.referenceTokensPerSecond),
				timeToFirstTokenMs: known(health.medianTimeToFirstTokenMs),
				retryAt: known(health.retryAt),
			},
			quota: (quota?.windows ?? []).map((window) => ({
				windowId: window.id,
				remainingPct: known(window.remainingPct),
				reservePct: window.reservePct,
				resetsAt: known(window.resetsAt),
				reserveReachedAt: known(window.reserveReachedAt),
			})),
			context: {
				activeTokens: known(context?.figures.activeContextTokens),
				economicallyAdmissibleTokens: known(context?.figures.economicallyAdmissibleContextTokens),
				nextUnitTokens: known(context?.figures.neededForNextUnitTokens),
				recommendation: known(context?.recommendation),
			},
			budget: {
				remainingGrossTokens: known(context?.figures.remainingGrossTokens),
				remainingNewTokens: known(context?.figures.remainingNewTokens),
			},
		};
	});
	const keys = new Set(params.agents.map((agent) => podaProviderTargetKey(agent.target)));
	if (params.agents.length > 1 && keys.size === 1) alerts.push("every agent depends on the same provider");
	return {
		extension: PODA_COCKPIT_EXTENSION_ID,
		extensionVersion: PODA_COCKPIT_EXTENSION_VERSION,
		missionId: params.missionId,
		agents,
		nextDecision: params.decision && {
			action: params.decision.action,
			destinationId: known(params.decision.destinationId),
			reasons: params.decision.reasons,
			alternativesRefused: params.decision.rejected,
			executed: false,
		},
		checkpoints: params.checkpoints ?? [],
		compactions: params.compactions ?? [],
		migrations: params.migrations ?? [],
		alerts,
		inferenceConsumedByObserver: false,
	};
}
