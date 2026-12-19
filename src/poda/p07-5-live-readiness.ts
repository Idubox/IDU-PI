/**
 * PODA v0.1 — real Pi + CommandCode transport readiness.
 *
 * This module prepares and validates the real transport without calling it.
 * Activation is bound to an approved activation artifact (mission contract,
 * approved revision, verifier/budget/policy hashes, RunId, operator, fresh
 * quota and provider identity); `PODA_ALLOW_REAL_PROVIDER=1` alone is never
 * sufficient. Credentials are broker-only; the worker never receives them.
 */
import { createHash } from "node:crypto";
import type { QuotaSnapshot } from "../types.js";
import type { PodaMissionContract } from "./poda-mission-contract.js";
import {
	verifyPodaBuildIdentity,
	type PodaBuildIdentity,
	type PodaExpectedBuildIdentity,
} from "./p07-5-build-identity.js";

export const PODA_LIVE_PROVIDER_IDENTITY = Object.freeze({
	provider: "commandcode" as const,
	endpoint: "https://api.commandcode.ai/provider/v1" as const,
	chatRoute: "/provider/v1/chat/completions" as const,
	modelAlias: "deepseek/deepseek-v4.1-flash" as const,
	billingKind: "subscription" as const,
	harnessVersion: "1.10.0" as const,
	requestTimeoutMs: 120_000,
	stallTimeoutMs: 60_000,
});

export const PODA_LIVE_SERVICE_WINDOW_PROVENANCE = "service_window_unpinned" as const;

export const PODA_LIVE_MINIMAL_BUDGET = Object.freeze({
	maxTurns: 1,
	maxGenerativeProcesses: 1,
	maxGrossTokens: 20_000,
	maxNewTokens: 8_000,
	maxWallClockMs: 180_000,
	maxNativeActivityEvents: 20,
	maxAdditionalUsd: 0,
	providerCaps: Object.freeze({ commandcode: Object.freeze({ max5hPp: 1, maxWeeklyPp: 0.5 }) }),
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
});

export const PODA_LIVE_MINIMAL_POLICY = Object.freeze({
	policyVersion: "poda-live-minimal/v1",
	status: "prepared_inactive",
	noFallback: true,
	noHostFallback: true,
	requestedObservedSeparated: true,
	controllerOwnsWrites: true,
	workerEngramReadOnly: true,
	serviceWindowProvenance: PODA_LIVE_SERVICE_WINDOW_PROVENANCE,
	policyPromotionAllowed: false,
	modelRevisionAttribution: "none" as const,
});

export const PODA_LIVE_EGRESS_PLAN = Object.freeze({
	workerNetwork: "mission_internal_only",
	brokerNetwork: "mission_internal_only",
	brokerEgress: "allowlist_proxy_only",
	allowedHost: "api.commandcode.ai",
	allowedPort: 443,
	generalInternet: false,
	proxyMechanism: "src/lab.ts PROXY_SCRIPT fixed-host CONNECT allowlist",
});

export function isAllowedPodaEgressHost(host: string, port: number): boolean {
	return host === PODA_LIVE_EGRESS_PLAN.allowedHost && port === PODA_LIVE_EGRESS_PLAN.allowedPort;
}

export interface PodaLiveActivationEnvelope {
	readonly schemaVersion: 1;
	readonly activationId: string;
	readonly authorizationSource: "approved_activation_artifact" | "env_flag";
	readonly activationArtifactSha256: string;
	readonly runId: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly authorizedAt: string;
	readonly missionId: string;
	readonly missionContractSha256: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly verifierArtifactSha256: string;
	readonly budgetSha256: string;
	readonly policySha256: string;
	readonly build: PodaExpectedBuildIdentity;
	readonly provider: {
		readonly provider: "commandcode";
		readonly accountLabel: string;
		readonly endpoint: string;
		readonly modelAlias: string;
		readonly requestedModel: string;
		readonly subscription: "subscription" | "plan";
		readonly harnessVersion: string;
		readonly billingKind: "subscription";
		readonly observedModelRevision: string | null;
		readonly modelRevisionAttribution: "none";
		/** sha256 of the broker-only experimental credential; never the credential itself. */
		readonly credentialFingerprintSha256: string;
	};
	readonly egress: {
		readonly allowedHost: string;
		readonly allowedPort: number;
		readonly generalInternet: boolean;
		readonly proxyMechanism: string;
		readonly workerNetwork: "internal_only";
		readonly brokerEgress: "proxy_only";
	};
	readonly credential: {
		readonly brokerOnly: true;
		readonly workerAccess: false;
		readonly source: "broker_stdin_only";
		readonly opencodeGoSeparated: true;
	};
	readonly quota: {
		readonly capturedAt: string;
		readonly stale: boolean;
		readonly remaining5hPct: number | null;
		readonly remainingWeeklyPct: number | null;
		readonly resetsAt5h: string | null;
		readonly resetsAtWeekly: string | null;
	};
	readonly budget: {
		readonly maxTurns: number;
		readonly maxGenerativeProcesses: number;
		readonly maxGrossTokens: number;
		readonly maxNewTokens: number;
		readonly maxWallClockMs: number;
		readonly maxNativeActivityEvents: number;
		readonly maxAdditionalUsd: number;
		readonly reserve5hPct: number;
		readonly reserveWeeklyPct: number;
		readonly providerMax5hPp: number;
		readonly providerMaxWeeklyPp: number;
	};
	readonly controls: {
		readonly prohibitsFallback: true;
		readonly requestedObservedSeparated: true;
		readonly deadlineEnforced: true;
		readonly revocationEnforced: true;
		readonly terminationEnforced: true;
		readonly conservativeInterruptedAccounting: true;
		readonly serviceWindowProvenance: "service_window_unpinned";
		readonly policyPromotionAllowed: false;
		readonly attributedModelRevision: null;
	};
}

export interface PodaLiveReadinessInput {
	readonly envelope: PodaLiveActivationEnvelope | null;
	readonly missionContract: PodaMissionContract;
	readonly policy: unknown;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly verifierArtifactSha256: string;
	readonly quotaSnapshot: QuotaSnapshot | null;
	readonly brokerCredentialPresent: boolean;
	readonly workerEnvKeys: readonly string[];
	readonly brokerEnvKeys: readonly string[];
	readonly buildIdentity?: PodaBuildIdentity | null;
	readonly nowMs?: number;
	readonly maxQuotaAgeMs?: number;
}

const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const FORBIDDEN_REFS = new Set(["main", "master", "head", "origin/main", "origin/master"]);
const WORKER_FORBIDDEN_ENV = /^(OPENCODE_|CODEX_|CLAUDE_|ANTHROPIC_|OPENAI_|COMMANDCODE_|ASTRA_)/i;

export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
	const obj = value as Record<string, unknown>;
	return `{${Object.keys(obj)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
		.join(",")}}`;
}

export function sha256Canonical(value: unknown): string {
	return createHash("sha256")
		.update(typeof value === "string" ? value : canonicalJson(value))
		.digest("hex");
}

export function evaluatePodaLiveReadiness(input: PodaLiveReadinessInput): {
	allowed: boolean;
	reasons: string[];
	checks: Record<string, boolean>;
} {
	const reasons: string[] = [];
	const checks: Record<string, boolean> = {};
	const now = input.nowMs ?? Date.now();
	const contract = input.missionContract;
	const e = input.envelope;

	checks.activation_artifact_present = e !== null;
	if (!e) {
		reasons.push("real-provider activation artifact is required; an environment flag alone is not authorization");
		return { allowed: false, reasons, checks };
	}
	if (e.schemaVersion !== 1) reasons.push("activation schemaVersion must be 1");
	checks.authorization_source_is_artifact = e.authorizationSource === "approved_activation_artifact";
	if (!checks.authorization_source_is_artifact) {
		reasons.push("activation must come from an approved activation artifact, not an environment flag");
	}
	checks.activation_artifact_hash = SHA64.test(e.activationArtifactSha256);
	if (!checks.activation_artifact_hash) reasons.push("activationArtifactSha256 must be sha256");
	checks.run_id = Boolean(e.runId?.trim());
	checks.operator = Boolean(e.operatorId?.trim());
	checks.authorization_reference = Boolean(e.authorizationReference?.trim());
	checks.authorized_at = Number.isFinite(Date.parse(e.authorizedAt));
	for (const [name, ok] of Object.entries({
		run_id: checks.run_id,
		operator: checks.operator,
		authorization_reference: checks.authorization_reference,
		authorized_at: checks.authorized_at,
	})) {
		if (!ok) reasons.push(`activation ${name} missing/invalid`);
	}
	checks.mission_id_matches = e.missionId === contract.missionId;
	if (!checks.mission_id_matches) reasons.push("activation missionId differs from contract");
	checks.contract_hash_matches = e.missionContractSha256.toLowerCase() === sha256Canonical(contract);
	if (!checks.contract_hash_matches) reasons.push("activation missionContractSha256 does not match the contract");
	checks.budget_hash_matches = e.budgetSha256.toLowerCase() === sha256Canonical(contract.budget);
	if (!checks.budget_hash_matches) reasons.push("activation budgetSha256 does not match the contract budget");
	checks.policy_hash_matches = e.policySha256.toLowerCase() === sha256Canonical(input.policy);
	if (!checks.policy_hash_matches) reasons.push("activation policySha256 does not match the prepared policy");
	checks.verifier_hash_matches =
		e.verifierArtifactSha256.toLowerCase() === input.verifierArtifactSha256.toLowerCase();
	if (!checks.verifier_hash_matches) reasons.push("activation verifier hash differs from the approved verifier");
	checks.approved_revision_ref_matches =
		e.approvedRevisionRef === input.approvedRevisionRef &&
		!FORBIDDEN_REFS.has(e.approvedRevisionRef.trim().toLowerCase());
	if (!checks.approved_revision_ref_matches) reasons.push("activation approved revision ref is missing/mutable");
	checks.approved_revision_sha_matches =
		SHA40.test(e.approvedRevisionSha) &&
		e.approvedRevisionSha.toLowerCase() === input.approvedRevisionSha.toLowerCase();
	if (!checks.approved_revision_sha_matches) reasons.push("activation approved revision SHA differs");
	if (input.buildIdentity) {
		const buildCheck = verifyPodaBuildIdentity({ expected: e.build, actual: input.buildIdentity });
		checks.build_identity_matches = buildCheck.valid;
		reasons.push(...buildCheck.reasons);
	} else {
		checks.build_identity_matches = false;
		reasons.push("running build identity was not observed");
	}

	const p = e.provider;
	checks.provider_exact =
		p.provider === PODA_LIVE_PROVIDER_IDENTITY.provider &&
		p.endpoint === PODA_LIVE_PROVIDER_IDENTITY.endpoint &&
		p.modelAlias === PODA_LIVE_PROVIDER_IDENTITY.modelAlias &&
		p.requestedModel === PODA_LIVE_PROVIDER_IDENTITY.modelAlias &&
		p.harnessVersion === PODA_LIVE_PROVIDER_IDENTITY.harnessVersion &&
		p.billingKind === PODA_LIVE_PROVIDER_IDENTITY.billingKind;
	if (!checks.provider_exact) reasons.push("activation provider identity/endpoint/model/subscription mismatch");
	checks.account_label = Boolean(p.accountLabel?.trim());
	if (!checks.account_label) reasons.push("activation provider account label missing");
	checks.credential_fingerprint = SHA64.test(p.credentialFingerprintSha256 ?? "");
	if (!checks.credential_fingerprint) reasons.push("activation provider credential fingerprint missing/invalid");
	checks.model_revision_unknown_only =
		(p.observedModelRevision === null || p.observedModelRevision === "unknown") &&
		p.modelRevisionAttribution === "none";
	if (!checks.model_revision_unknown_only) {
		reasons.push("activation must not attribute an unknown model revision (e.g. 1214)");
	}

	const eg = e.egress;
	checks.egress_exact =
		eg.allowedHost === PODA_LIVE_EGRESS_PLAN.allowedHost &&
		eg.allowedPort === PODA_LIVE_EGRESS_PLAN.allowedPort &&
		eg.generalInternet === false &&
		eg.workerNetwork === "internal_only" &&
		eg.brokerEgress === "proxy_only";
	if (!checks.egress_exact) reasons.push("activation egress is not the fixed CommandCode allowlist");
	checks.egress_proxy_mechanism = eg.proxyMechanism === PODA_LIVE_EGRESS_PLAN.proxyMechanism;
	if (!checks.egress_proxy_mechanism) reasons.push("activation egress does not use the lab allowlist proxy");

	const c = e.credential;
	checks.credential_broker_only =
		c.brokerOnly === true &&
		c.workerAccess === false &&
		c.source === "broker_stdin_only" &&
		c.opencodeGoSeparated === true;
	if (!checks.credential_broker_only) reasons.push("credential is not broker-only/OpenCode-Go separated");
	checks.broker_credential_present = input.brokerCredentialPresent;
	if (!checks.broker_credential_present) reasons.push("broker-only provider credential is not present");
	checks.worker_has_no_provider_env = !input.workerEnvKeys.some((key) => WORKER_FORBIDDEN_ENV.test(key));
	if (!checks.worker_has_no_provider_env) reasons.push("worker environment contains provider/development credential keys");
	checks.broker_has_no_opencode_go_env = !input.brokerEnvKeys.some((key) => /^OPENCODE_/i.test(key));
	if (!checks.broker_has_no_opencode_go_env) reasons.push("broker environment contains OpenCode Go development keys");

	const q = e.quota;
	const quotaAgeMs = Date.parse(q.capturedAt);
	checks.quota_fresh =
		!q.stale &&
		Number.isFinite(quotaAgeMs) &&
		now - quotaAgeMs >= 0 &&
		now - quotaAgeMs <= (input.maxQuotaAgeMs ?? 10 * 60_000) &&
		q.remaining5hPct !== null &&
		q.remainingWeeklyPct !== null;
	if (!checks.quota_fresh) reasons.push("activation quota is stale/unknown; a fresh CommandCode quota is required");
	if (input.quotaSnapshot) {
		const snapshotAge = Date.parse(input.quotaSnapshot.capturedAt);
		const freshSnapshot =
			!input.quotaSnapshot.stale &&
			Number.isFinite(snapshotAge) &&
			now - snapshotAge >= 0 &&
			now - snapshotAge <= (input.maxQuotaAgeMs ?? 10 * 60_000);
		checks.quota_snapshot_fresh = freshSnapshot;
		if (!freshSnapshot) reasons.push("provided quota snapshot is stale or future-dated");
	} else {
		checks.quota_snapshot_fresh = false;
		reasons.push("quota snapshot was not observed");
	}

	const b = e.budget;
	const expectedBudget = contract.budget;
	checks.budget_matches_contract =
		b.maxTurns === expectedBudget.maxTurns &&
		b.maxGenerativeProcesses === expectedBudget.maxGenerativeProcesses &&
		b.maxGrossTokens === expectedBudget.maxGrossTokens &&
		b.maxNewTokens === expectedBudget.maxNewTokens &&
		b.maxWallClockMs === expectedBudget.maxWallClockMs &&
		b.maxNativeActivityEvents === expectedBudget.maxNativeActivityEvents &&
		b.maxAdditionalUsd === expectedBudget.maxAdditionalUsd;
	if (!checks.budget_matches_contract) reasons.push("activation budget differs from the mission contract budget");
	checks.reserves_present =
		b.reserve5hPct >= 20 && b.reserveWeeklyPct >= 25 && b.providerMax5hPp >= 0 && b.providerMaxWeeklyPp >= 0;
	if (!checks.reserves_present) reasons.push("activation reserves or provider caps are missing/insufficient");

	const ctl = e.controls;
	checks.controls_exact =
		ctl.prohibitsFallback === true &&
		ctl.requestedObservedSeparated === true &&
		ctl.deadlineEnforced === true &&
		ctl.revocationEnforced === true &&
		ctl.terminationEnforced === true &&
		ctl.conservativeInterruptedAccounting === true &&
		ctl.serviceWindowProvenance === PODA_LIVE_SERVICE_WINDOW_PROVENANCE &&
		ctl.policyPromotionAllowed === false &&
		ctl.attributedModelRevision === null;
	if (!checks.controls_exact) reasons.push("activation controls are incomplete or promote an unknown model revision");

	return { allowed: reasons.length === 0, reasons: [...new Set(reasons)], checks };
}

export interface PodaProviderUsageObservation {
	readonly inputTokens: number | null;
	readonly cachedInputTokens: number | null;
	readonly cacheWriteTokens: number | null;
	readonly outputTokens: number | null;
	readonly totalTokens: number | null;
	readonly observed: boolean;
	readonly responseId: string | null;
	readonly provider: string | null;
	readonly model: string | null;
}

/**
 * Normalizes usage from OpenAI/CommandCode-compatible SSE chunks. Unknown
 * fields stay `null`; they are never reported as zero.
 */
export function parsePodaProviderUsage(events: readonly Record<string, unknown>[]): PodaProviderUsageObservation {
	let inputTokens: number | null = null;
	let cachedInputTokens: number | null = null;
	let cacheWriteTokens: number | null = null;
	let outputTokens: number | null = null;
	let totalTokens: number | null = null;
	let responseId: string | null = null;
	let provider: string | null = null;
	let model: string | null = null;
	for (const event of events) {
		if (typeof event.id === "string") responseId = event.id;
		if (typeof event.provider === "string") provider = event.provider;
		if (typeof event.model === "string") model = event.model;
		const usage = event.usage as Record<string, unknown> | undefined;
		if (!usage) continue;
		if (typeof usage.prompt_tokens === "number") inputTokens = usage.prompt_tokens;
		if (typeof usage.completion_tokens === "number") outputTokens = usage.completion_tokens;
		if (typeof usage.total_tokens === "number") totalTokens = usage.total_tokens;
		const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
		if (typeof details?.cached_tokens === "number") cachedInputTokens = details.cached_tokens;
		if (typeof usage.cache_read_input_tokens === "number") cachedInputTokens = usage.cache_read_input_tokens;
		if (typeof usage.cache_creation_input_tokens === "number") cacheWriteTokens = usage.cache_creation_input_tokens;
	}
	const observed =
		inputTokens !== null || cachedInputTokens !== null || outputTokens !== null || totalTokens !== null;
	return {
		inputTokens,
		cachedInputTokens,
		cacheWriteTokens,
		outputTokens,
		totalTokens,
		observed,
		responseId,
		provider,
		model,
	};
}

export function validatePodaProviderIdentityEcho(params: {
	readonly observation: PodaProviderUsageObservation;
	readonly expectedProvider: string;
	readonly expectedModelAlias: string;
}): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (!params.observation.observed) reasons.push("provider usage was not observed");
	if (params.observation.provider && params.observation.provider !== params.expectedProvider) {
		reasons.push(`observed provider "${params.observation.provider}" differs from "${params.expectedProvider}"`);
	}
	if (params.observation.model && params.observation.model !== params.expectedModelAlias) {
		reasons.push(`observed model "${params.observation.model}" differs from "${params.expectedModelAlias}"`);
	}
	return { valid: reasons.length === 0, reasons };
}

export const PODA_LIVE_READINESS_CONTRACT = Object.freeze({
	activation: "approved_activation_artifact_with_contract_revision_verifier_budget_policy_run_operator_quota",
	envFlagAloneIsInsufficient: true,
	provider: PODA_LIVE_PROVIDER_IDENTITY,
	egress: PODA_LIVE_EGRESS_PLAN,
	credentialDelivery: "broker_stdin_only_no_process_env_no_argv_no_persistent_files",
	providerUsageObservedFields: ["input", "cached", "cacheWrite", "output", "total", "responseId", "provider", "model"],
	serviceWindowProvenance: PODA_LIVE_SERVICE_WINDOW_PROVENANCE,
});

export function buildPodaLiveActivationTemplate(params: {
	readonly missionContract: PodaMissionContract;
	readonly policy: unknown;
	readonly runId: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly verifierArtifactSha256: string;
	readonly accountLabel: string;
	readonly credentialFingerprintSha256: string;
	readonly build: PodaExpectedBuildIdentity;
	readonly quotaSnapshot: QuotaSnapshot | null;
	readonly activationArtifactSha256?: string;
}): PodaLiveActivationEnvelope {
	const contract = params.missionContract;
	const budget = contract.budget;
	const quotaCapturedAt = params.quotaSnapshot?.capturedAt ?? new Date(0).toISOString();
	const windows = params.quotaSnapshot
		? Object.values(params.quotaSnapshot.meters).flatMap((meter) => Object.values(meter.windows))
		: [];
	const remaining = windows
		.map((window) => window.remainingPercent)
		.filter((value): value is number => typeof value === "number");
	return {
		schemaVersion: 1,
		activationId: `live-activation-${params.runId}`,
		authorizationSource: "approved_activation_artifact",
		activationArtifactSha256: params.activationArtifactSha256 ?? "0".repeat(64),
		runId: params.runId,
		operatorId: params.operatorId,
		authorizationReference: params.authorizationReference,
		authorizedAt: new Date().toISOString(),
		missionId: contract.missionId,
		missionContractSha256: sha256Canonical(contract),
		approvedRevisionRef: params.approvedRevisionRef,
		approvedRevisionSha: params.approvedRevisionSha,
		verifierArtifactSha256: params.verifierArtifactSha256,
		budgetSha256: sha256Canonical(contract.budget),
		policySha256: sha256Canonical(params.policy),
		build: params.build,
		provider: {
			provider: PODA_LIVE_PROVIDER_IDENTITY.provider,
			accountLabel: params.accountLabel,
			endpoint: PODA_LIVE_PROVIDER_IDENTITY.endpoint,
			modelAlias: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			requestedModel: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			subscription: "subscription",
			harnessVersion: PODA_LIVE_PROVIDER_IDENTITY.harnessVersion,
			billingKind: PODA_LIVE_PROVIDER_IDENTITY.billingKind,
			observedModelRevision: null,
			modelRevisionAttribution: "none",
			credentialFingerprintSha256: params.credentialFingerprintSha256,
		},
		egress: {
			allowedHost: PODA_LIVE_EGRESS_PLAN.allowedHost,
			allowedPort: PODA_LIVE_EGRESS_PLAN.allowedPort,
			generalInternet: false,
			proxyMechanism: PODA_LIVE_EGRESS_PLAN.proxyMechanism,
			workerNetwork: "internal_only",
			brokerEgress: "proxy_only",
		},
		credential: {
			brokerOnly: true,
			workerAccess: false,
			source: "broker_stdin_only",
			opencodeGoSeparated: true,
		},
		quota: {
			capturedAt: quotaCapturedAt,
			stale: params.quotaSnapshot?.stale ?? true,
			remaining5hPct: remaining[0] ?? null,
			remainingWeeklyPct: remaining[1] ?? null,
			resetsAt5h: null,
			resetsAtWeekly: null,
		},
		budget: {
			maxTurns: budget.maxTurns,
			maxGenerativeProcesses: budget.maxGenerativeProcesses,
			maxGrossTokens: budget.maxGrossTokens,
			maxNewTokens: budget.maxNewTokens,
			maxWallClockMs: budget.maxWallClockMs,
			maxNativeActivityEvents: budget.maxNativeActivityEvents,
			maxAdditionalUsd: budget.maxAdditionalUsd,
			reserve5hPct: budget.reserve5hPct ?? 20,
			reserveWeeklyPct: budget.reserveWeeklyPct ?? 25,
			providerMax5hPp: budget.providerCaps?.commandcode?.max5hPp ?? 1,
			providerMaxWeeklyPp: budget.providerCaps?.commandcode?.maxWeeklyPp ?? 0.5,
		},
		controls: {
			prohibitsFallback: true,
			requestedObservedSeparated: true,
			deadlineEnforced: true,
			revocationEnforced: true,
			terminationEnforced: true,
			conservativeInterruptedAccounting: true,
			serviceWindowProvenance: PODA_LIVE_SERVICE_WINDOW_PROVENANCE,
			policyPromotionAllowed: false,
			attributedModelRevision: null,
		},
	};
}

