/**
 * `idu_do`: Minimal, stable, strictly opt-in capability manager for IDU-PI and PODA.
 *
 * Architectural boundaries:
 * - NOT a mandatory reasoning layer and NOT just an MCP search proxy.
 * - Orthogonal to abstract execution routes (`R0`–`R3`) and classification methods.
 * - Caller-supplied `dataClass`, `intent`, and `policy` in `IduDoRequest` are NEVER
 *   sources of authority: effective policy is derived from `ControlPlaneAuthority`
 *   (project/user/control-plane). Callers can ONLY tighten constraints, NEVER lower
 *   data sensitivity, escalate intent, or drop mandatory controls.
 * - Inside delegated workers (`IDU_WORKER=true`), `prepare_specialist` and any
 *   administrative security relaxation are refused fail-closed.
 */
import { detectDataFloor } from "./data-tiers.js";
import {
	describeCapabilitiesBatch,
	listCompactCapabilities,
	type CapabilityCatalogSnapshot,
	type CapabilityDescriptor,
	type EnforcedPermissionReport,
	type OperationIntent,
	type PermissionProfile,
} from "./capability-catalog.js";
import type { LazyCapabilityPool } from "./capability-pool.js";
import {
	compareIntentSeverity,
	McpSecurityCore,
} from "./mcp-security-core.js";
import type { OfflineScanFinding } from "./security-detect-offline.js";
import {
	DEFAULT_ADVISOR_POLICY,
	type AdvisorPolicy,
	type DataClass,
	type GateViolation,
	type ToolEndpointPolicy,
} from "./routing-advisor.js";
import {
	prepareWorkerCapsule,
	type PreparedWorkerCapsule,
} from "./worker-capsule.js";

export type MediationMode = "none" | "idu_do" | "external_proxy";

export type IduDoAction =
	| "resolve_direct"
	| "invoke"
	| "retrieve"
	| "discover"
	| "prepare_specialist";

export type ClassificationTierRef =
	| "L0_DETERMINISTIC"
	| "L1_FAST_DISAMBIGUATION"
	| "L2_HIGH_PRECISION_ARBITRATION";

export type ScoreKind =
	| "heuristic_score"
	| "calibrated_probability"
	| "observed_evidence";

/**
 * Control-plane authority derived from project, user, and platform policy.
 * This is the SOLE source of authority; caller hints in `IduDoRequest` can
 * only tighten these bounds, never relax them.
 */
export interface ControlPlaneAuthority {
	projectId: string;
	/** Minimum data class floor enforced by the control plane. */
	floorDataClass: DataClass;
	/** Maximum operation intent allowed for this caller/session. */
	maxAllowedIntent: OperationIntent;
	/** Authoritative policy (mandatory controls, ZDR, budget ceilings). */
	policy: AdvisorPolicy;
	/** Explicit remote authorization for D2 data, granted out-of-band by operator/project. */
	explicitRemoteAuthorizationForD2: boolean;
	/** Whether the caller is a delegated worker (`IDU_WORKER=true`). */
	isWorker: boolean;
	/** Optional context files for automatic data-floor escalation via `detectDataFloor`. */
	contextFiles?: string[];
	/** When false, skip heuristic task-text floor escalation (only for controlled D0 tests). */
	autoEscalateDataFloorFromQuery?: boolean;
}

export interface IduDoRequest {
	action: IduDoAction;
	taskId: string;
	/** Caller hint ONLY — never authoritative; cannot lower `authority.floorDataClass`. */
	requestedDataClass?: DataClass;
	/** Caller hint ONLY — never authoritative; cannot exceed `authority.maxAllowedIntent`. */
	requestedIntent?: OperationIntent;
	/** Caller policy tightening ONLY — cannot weaken ZDR, budget caps, or mandatory controls. */
	requestedPolicy?: Partial<Pick<AdvisorPolicy, "maxMeteredSpendUsd" | "maxLatencyMs" | "requireZdrForPrivate" | "mandatoryControls">>;
	/** Query string for `discover`, `resolve_direct`, or `retrieve`. */
	query?: string;
	/** Canonical capability ID (`<provider>::<name>`) for `invoke` / `retrieve`. */
	capabilityId?: string;
	/** Structured arguments for `invoke` / `resolve_direct`. */
	arguments?: Record<string, unknown>;
	/** Batch IDs to inspect full schema (`discover`). */
	capabilityIds?: string[];
	/** Optional provider filter for `discover`. */
	providerId?: string;
	/** Force deterministic-only discovery (escape hatch bypassing any semantic classifier). */
	deterministicOnly?: boolean;
	/** Specialist capsule specification for `prepare_specialist` (uses `worker-capsule.ts`). */
	specialist?: {
		harness: string;
		runId: string;
		allowedMcps?: string[];
		allowEngramWrite?: boolean;
		homeDir?: string;
		iduHome?: string;
	};
}

export interface DirectResolverSpec {
	id: string;
	description: string;
	intent: OperationIntent;
	idempotent: boolean | "unknown";
	endpointPolicy: ToolEndpointPolicy;
	matches: (query: string, args?: Record<string, unknown>) => boolean;
	execute: (query: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export interface VerifiedArtifactEntry {
	artifactId: string;
	description: string;
	sha256: string;
	capturedAt: string;
	dataClass: DataClass;
	content: unknown;
}

export interface CapabilityDiscoveryRecommendation {
	adapterId: string;
	tierExecuted: ClassificationTierRef;
	scoreKind: ScoreKind;
	status: "selected" | "ambiguous" | "abstain" | "unavailable";
	selections: Array<{ id: string; score: number; scoreKind: ScoreKind; rationale?: string }>;
	requiresClarification: boolean;
	latencyMs: number;
	meteredCostUsd: number | null;
	apiEquivalentUsd: number | null;
	warnings: string[];
}

export type OptionalDiscoveryClassifier = (params: {
	taskId: string;
	effectiveDataClass: DataClass;
	query: string;
	candidates: CapabilityDescriptor[];
	policy: AdvisorPolicy;
	explicitRemoteAuthorizationForD2: boolean;
}) => Promise<CapabilityDiscoveryRecommendation>;

export interface IduDoContext {
	authority: ControlPlaneAuthority;
	catalog: CapabilityCatalogSnapshot;
	securityCore: McpSecurityCore;
	pool?: LazyCapabilityPool;
	directResolvers?: DirectResolverSpec[];
	verifiedArtifacts?: VerifiedArtifactEntry[];
	/** Optional classifier hook (decoupled from `idu_do`; L0 lexical fallback always built-in). */
	classifier?: OptionalDiscoveryClassifier;
	nowMs?: () => number;
}

export interface EffectivePolicyResolution {
	allowed: boolean;
	effectiveDataClass: DataClass;
	effectiveMaxIntent: OperationIntent;
	effectivePolicy: AdvisorPolicy;
	violations: GateViolation[];
	notes: string[];
}

export interface IduDoResult {
	ok: boolean;
	action: IduDoAction;
	status:
		| "executed"
		| "resolved_direct"
		| "retrieved"
		| "discovered"
		| "prepared"
		| "abstained"
		| "blocked_authority"
		| "blocked_security"
		| "blocked_privacy"
		| "unknown_outcome"
		| "error";
	retrySafe: boolean;
	payload?: unknown;
	violations: GateViolation[];
	securityFindings?: OfflineScanFinding;
	permissionTransparency?: {
		runtimeBehaviorNotProvenByHash: true;
		declaredPermissions: PermissionProfile;
		enforcedPermissions: EnforcedPermissionReport;
	};
	effectiveAuthority: {
		dataClass: DataClass;
		maxIntent: OperationIntent;
		requireZdrForPrivate: boolean;
		mandatoryControls: string[];
	};
	telemetry: {
		mediationUsed: MediationMode;
		classifierIdUsed: string | null;
		classifierTierUsed: ClassificationTierRef | null;
		scoreKind: ScoreKind | null;
		latencyMs: number;
		meteredCostUsd: number | null;
		apiEquivalentUsd: number | null;
		capabilitiesConsidered: number;
		capabilitiesInvoked: string[];
	};
}

const DATA_CLASS_RANK: Record<DataClass, number> = {
	D0: 0,
	D1: 1,
	D2: 2,
	D3: 3,
};

function maxDataClass(a: DataClass, b: DataClass): DataClass {
	return DATA_CLASS_RANK[a] >= DATA_CLASS_RANK[b] ? a : b;
}

/**
 * Derives effective policy strictly from `ControlPlaneAuthority`.
 * Rejects fail-closed any caller attempt to downgrade data sensitivity,
 * escalate intent, weaken ZDR/budget caps, or drop mandatory controls.
 */
export function resolveEffectiveControlPlanePolicy(
	authority: ControlPlaneAuthority,
	request: IduDoRequest,
): EffectivePolicyResolution {
	const violations: GateViolation[] = [];
	const notes: string[] = [];

	// 1. Data class floor from control plane + optional automatic text/file floor.
	let floor: DataClass = authority.floorDataClass;
	if (authority.autoEscalateDataFloorFromQuery !== false && request.query) {
		const detected = detectDataFloor({
			task: request.query,
			contextFiles: authority.contextFiles,
		});
		if (detected.tier === "critico") {
			floor = maxDataClass(floor, "D2");
			notes.push(`Auto-escalated floor to ${floor} (${detected.reason}).`);
		}
	}

	let effectiveDataClass: DataClass = floor;
	if (request.requestedDataClass) {
		if (DATA_CLASS_RANK[request.requestedDataClass] < DATA_CLASS_RANK[floor]) {
			violations.push({
				code: "PRIVACY_UNVERIFIED_POLICY",
				detail: `Caller attempted to downgrade dataClass from control-plane floor "${floor}" to "${request.requestedDataClass}". Callers cannot reduce sensitivity.`,
			});
		} else {
			effectiveDataClass = maxDataClass(floor, request.requestedDataClass);
		}
	}

	// 2. Intent ceiling from control plane (caller may only lower intent, e.g. write -> read).
	let effectiveMaxIntent: OperationIntent = authority.maxAllowedIntent;
	if (request.requestedIntent) {
		if (compareIntentSeverity(request.requestedIntent, authority.maxAllowedIntent) > 0) {
			violations.push({
				code: "SECURITY_PERMISSION_MISMATCH",
				detail: `Caller requested intent="${request.requestedIntent}", exceeding control-plane ceiling "${authority.maxAllowedIntent}". Callers cannot expand permissions.`,
			});
		} else {
			effectiveMaxIntent = request.requestedIntent;
		}
	}

	// 3. Policy tightening only (never weaken ZDR, never raise metered cap, never drop mandatory controls).
	const base = authority.policy;
	const reqPol = request.requestedPolicy;
	let maxMeteredSpendUsd = base.maxMeteredSpendUsd;
	let maxLatencyMs = base.maxLatencyMs;
	let requireZdrForPrivate = base.requireZdrForPrivate;
	const mandatoryControls = [...base.mandatoryControls];

	if (reqPol) {
		if (reqPol.requireZdrForPrivate === false && base.requireZdrForPrivate === true) {
			violations.push({
				code: "PRIVACY_ZDR_REQUIRED",
				detail: "Caller attempted to disable requireZdrForPrivate enforced by control plane.",
			});
		} else if (reqPol.requireZdrForPrivate === true) {
			requireZdrForPrivate = true;
		}

		if (reqPol.maxMeteredSpendUsd !== undefined) {
			if (
				reqPol.maxMeteredSpendUsd === null &&
				base.maxMeteredSpendUsd !== null
			) {
				violations.push({
					code: "BUDGET_METERED_EXCEEDED",
					detail: "Caller attempted to remove control-plane maxMeteredSpendUsd cap.",
				});
			} else if (
				reqPol.maxMeteredSpendUsd !== null &&
				base.maxMeteredSpendUsd !== null &&
				reqPol.maxMeteredSpendUsd > base.maxMeteredSpendUsd
			) {
				violations.push({
					code: "BUDGET_METERED_EXCEEDED",
					detail: `Caller attempted to raise maxMeteredSpendUsd ($${reqPol.maxMeteredSpendUsd}) above control-plane cap ($${base.maxMeteredSpendUsd}).`,
				});
			} else if (reqPol.maxMeteredSpendUsd !== null) {
				maxMeteredSpendUsd = reqPol.maxMeteredSpendUsd;
			}
		}

		if (reqPol.maxLatencyMs !== undefined && reqPol.maxLatencyMs !== null) {
			if (base.maxLatencyMs === null || reqPol.maxLatencyMs < base.maxLatencyMs) {
				maxLatencyMs = reqPol.maxLatencyMs;
			}
		}

		if (Array.isArray(reqPol.mandatoryControls)) {
			const requestedLower = new Set(reqPol.mandatoryControls.map((c) => c.toLowerCase()));
			for (const ctrl of base.mandatoryControls) {
				if (!requestedLower.has(ctrl.toLowerCase())) {
					violations.push({
						code: "SECURITY_MISSING_MANDATORY_CONTROL",
						detail: `Caller attempted to drop control-plane mandatory control "${ctrl}".`,
					});
				}
			}
			for (const extra of reqPol.mandatoryControls) {
				if (!mandatoryControls.some((c) => c.toLowerCase() === extra.toLowerCase())) {
					mandatoryControls.push(extra);
				}
			}
		}
	}

	return {
		allowed: violations.length === 0,
		effectiveDataClass,
		effectiveMaxIntent,
		effectivePolicy: {
			...base,
			maxMeteredSpendUsd,
			maxLatencyMs,
			requireZdrForPrivate,
			mandatoryControls,
		},
		violations,
		notes,
	};
}

function deterministicLexicalScore(query: string, cap: CapabilityDescriptor): number {
	const terms = query
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter((t) => t.length >= 2);
	if (terms.length === 0) return 0;
	const haystack = `${cap.id} ${cap.name} ${cap.providerId} ${cap.routingHint ?? ""} ${cap.description}`.toLowerCase();
	let hits = 0;
	for (const term of terms) {
		if (cap.name.toLowerCase() === term || cap.id.toLowerCase() === term) {
			hits += 2;
		} else if (haystack.includes(term)) {
			hits += 1;
		}
	}
	return Math.min(1, hits / Math.max(1, terms.length * 1.5));
}

function checkDirectEndpointPrivacy(
	policy: ToolEndpointPolicy,
	dataClass: DataClass,
	requireZdrForPrivate: boolean,
	explicitRemoteAuthD2: boolean,
): GateViolation[] {
	const violations: GateViolation[] = [];
	if (dataClass === "D0") return violations;
	if (dataClass === "D3") {
		if (policy.egress !== "local_only" || !policy.policyVerified) {
			violations.push({
				code: "PRIVACY_D3_FORBIDDEN",
				detail: `Direct resolver "${policy.name}" cannot access D3 secrets without verified local_only isolation.`,
			});
		}
		return violations;
	}
	if (policy.egress === "unknown" || !policy.policyVerified) {
		violations.push({
			code: "PRIVACY_UNVERIFIED_POLICY",
			detail: `Direct resolver "${policy.name}" lacks verified egress/privacy policy for ${dataClass}.`,
		});
		return violations;
	}
	if (policy.egress === "remote_endpoint") {
		if (!policy.effectiveEndpoint) {
			violations.push({
				code: "PRIVACY_MISSING_ENDPOINT_IDENTITY",
				detail: `Remote direct resolver "${policy.name}" has no declared effectiveEndpoint.`,
			});
		}
		if (policy.training !== "deny") {
			violations.push({
				code: "PRIVACY_TRAINING_NOT_DENIED",
				detail: `Remote direct resolver "${policy.name}" does not deny training.`,
			});
		}
		if (requireZdrForPrivate && policy.retention !== "zero") {
			violations.push({
				code: "PRIVACY_ZDR_REQUIRED",
				detail: `Remote direct resolver "${policy.name}" does not guarantee ZDR.`,
			});
		}
		if (dataClass === "D2" && !explicitRemoteAuthD2) {
			violations.push({
				code: "PRIVACY_D2_REMOTE_UNAUTHORISED",
				detail: `Remote direct resolver "${policy.name}" requires explicit remote authorization for D2.`,
			});
		}
	}
	return violations;
}

/**
 * Executes an `idu_do` capability request under control-plane authority.
 */
export async function executeIduDo(
	request: IduDoRequest,
	ctx: IduDoContext,
): Promise<IduDoResult> {
	const nowMs = ctx.nowMs ?? (() => Date.now());
	const startedAt = nowMs();

	const resolved = resolveEffectiveControlPlanePolicy(ctx.authority, request);
	const effectiveAuthority = {
		dataClass: resolved.effectiveDataClass,
		maxIntent: resolved.effectiveMaxIntent,
		requireZdrForPrivate: resolved.effectivePolicy.requireZdrForPrivate,
		mandatoryControls: resolved.effectivePolicy.mandatoryControls,
	};

	const makeTelemetry = (partial?: Partial<IduDoResult["telemetry"]>): IduDoResult["telemetry"] => ({
		mediationUsed: "idu_do",
		classifierIdUsed: null,
		classifierTierUsed: null,
		scoreKind: null,
		latencyMs: Math.max(0, nowMs() - startedAt),
		meteredCostUsd: 0,
		apiEquivalentUsd: 0,
		capabilitiesConsidered: ctx.catalog.capabilities.length,
		capabilitiesInvoked: [],
		...partial,
	});

	if (!resolved.allowed) {
		return {
			ok: false,
			action: request.action,
			status: "blocked_authority",
			retrySafe: false,
			violations: resolved.violations,
			effectiveAuthority,
			telemetry: makeTelemetry(),
		};
	}

	switch (request.action) {
		case "discover": {
			if (request.capabilityIds && request.capabilityIds.length > 0) {
				const batch = describeCapabilitiesBatch(ctx.catalog, request.capabilityIds, 5);
				return {
					ok: true,
					action: "discover",
					status: "discovered",
					retrySafe: true,
					payload: { mode: "describe_batch", ...batch },
					violations: [],
					effectiveAuthority,
					telemetry: makeTelemetry({
						classifierIdUsed: "deterministic:batch_describe",
						classifierTierUsed: "L0_DETERMINISTIC",
						scoreKind: "heuristic_score",
					}),
				};
			}

			const candidates = ctx.catalog.capabilities.filter((cap) => {
				if (request.providerId && cap.providerId !== request.providerId) return false;
				return compareIntentSeverity(cap.intent, resolved.effectiveMaxIntent) <= 0;
			});

			const query = request.query?.trim() ?? "";
			if (!query) {
				return {
					ok: true,
					action: "discover",
					status: "discovered",
					retrySafe: true,
					payload: {
						mode: "compact_list",
						items: listCompactCapabilities(ctx.catalog, {
							providerId: request.providerId,
						}).filter((c) => compareIntentSeverity(c.intent, resolved.effectiveMaxIntent) <= 0),
					},
					violations: [],
					effectiveAuthority,
					telemetry: makeTelemetry({
						classifierIdUsed: "deterministic:catalog_list",
						classifierTierUsed: "L0_DETERMINISTIC",
						scoreKind: "heuristic_score",
						capabilitiesConsidered: candidates.length,
					}),
				};
			}

			// Optional classifier recommendation (deterministic code STILL owns all hard filters).
			if (!request.deterministicOnly && ctx.classifier) {
				const rec = await ctx.classifier({
					taskId: request.taskId,
					effectiveDataClass: resolved.effectiveDataClass,
					query,
					candidates,
					policy: resolved.effectivePolicy,
					explicitRemoteAuthorizationForD2: ctx.authority.explicitRemoteAuthorizationForD2,
				});
				if (rec.status === "abstain" || rec.requiresClarification) {
					return {
						ok: false,
						action: "discover",
						status: "abstained",
						retrySafe: true,
						payload: {
							mode: "classifier_abstain",
							requiresClarification: true,
							warnings: rec.warnings,
							escapeHatchHint: "Re-run discover with deterministicOnly=true or providerId filter.",
						},
						violations: [],
						effectiveAuthority,
						telemetry: makeTelemetry({
							classifierIdUsed: rec.adapterId,
							classifierTierUsed: rec.tierExecuted,
							scoreKind: rec.scoreKind,
							meteredCostUsd: rec.meteredCostUsd,
							apiEquivalentUsd: rec.apiEquivalentUsd,
							capabilitiesConsidered: candidates.length,
						}),
					};
				}
				if (rec.status === "selected") {
					const byId = new Map(candidates.map((c) => [c.id, c]));
					const matched = rec.selections
						.map((s) => ({
							capability: byId.get(s.id),
							score: s.score,
							scoreKind: s.scoreKind,
						}))
						.filter((x): x is { capability: CapabilityDescriptor; score: number; scoreKind: ScoreKind } => Boolean(x.capability))
						.map(({ capability, score, scoreKind }) => ({
							id: capability.id,
							kind: capability.kind,
							providerId: capability.providerId,
							intent: capability.intent,
							trustState: capability.trustState,
							compactSignature: capability.compactSignature,
							summary: (capability.routingHint ?? capability.description).slice(0, 160),
							score,
							scoreKind,
						}));
					return {
						ok: true,
						action: "discover",
						status: "discovered",
						retrySafe: true,
						payload: { mode: "classifier_recommended", matches: matched },
						violations: [],
						effectiveAuthority,
						telemetry: makeTelemetry({
							classifierIdUsed: rec.adapterId,
							classifierTierUsed: rec.tierExecuted,
							scoreKind: rec.scoreKind,
							meteredCostUsd: rec.meteredCostUsd,
							apiEquivalentUsd: rec.apiEquivalentUsd,
							capabilitiesConsidered: candidates.length,
						}),
					};
				}
			}

			// Built-in L0 deterministic lexical fallback (always available, zero GPU/network).
			const scored = candidates
				.map((cap) => ({
					cap,
					score: deterministicLexicalScore(query, cap),
				}))
				.filter((x) => x.score > 0)
				.sort((a, b) => b.score - a.score || a.cap.id.localeCompare(b.cap.id))
				.slice(0, 10)
				.map(({ cap, score }) => ({
					id: cap.id,
					kind: cap.kind,
					providerId: cap.providerId,
					intent: cap.intent,
					trustState: cap.trustState,
					compactSignature: cap.compactSignature,
					summary: (cap.routingHint ?? cap.description).slice(0, 160),
					score: Math.round(score * 1000) / 1000,
					scoreKind: "heuristic_score" as const,
				}));

			return {
				ok: true,
				action: "discover",
				status: "discovered",
				retrySafe: true,
				payload: { mode: "deterministic_lexical", matches: scored },
				violations: [],
				effectiveAuthority,
				telemetry: makeTelemetry({
					classifierIdUsed: "l0:deterministic_lexical",
					classifierTierUsed: "L0_DETERMINISTIC",
					scoreKind: "heuristic_score",
					capabilitiesConsidered: candidates.length,
				}),
			};
		}

		case "resolve_direct": {
			const query = request.query?.trim() ?? "";
			const resolvers = ctx.directResolvers ?? [];
			const match = resolvers.find((r) => r.matches(query, request.arguments));
			if (!match) {
				return {
					ok: false,
					action: "resolve_direct",
					status: "abstained",
					retrySafe: true,
					payload: { reason: "No deterministic direct resolver matched the query." },
					violations: [
						{
							code: "CAPABILITY_R0_NOT_APPLICABLE",
							detail: "No R0 direct resolver matched the requested query.",
						},
					],
					effectiveAuthority,
					telemetry: makeTelemetry({ capabilitiesConsidered: resolvers.length }),
				};
			}

			if (compareIntentSeverity(match.intent, resolved.effectiveMaxIntent) > 0) {
				return {
					ok: false,
					action: "resolve_direct",
					status: "blocked_security",
					retrySafe: false,
					violations: [
						{
							code: "SECURITY_PERMISSION_MISMATCH",
							detail: `Direct resolver "${match.id}" requires intent="${match.intent}", exceeding control-plane ceiling "${resolved.effectiveMaxIntent}".`,
						},
					],
					effectiveAuthority,
					telemetry: makeTelemetry({ capabilitiesConsidered: resolvers.length }),
				};
			}

			const privacyViolations = checkDirectEndpointPrivacy(
				match.endpointPolicy,
				resolved.effectiveDataClass,
				resolved.effectivePolicy.requireZdrForPrivate,
				ctx.authority.explicitRemoteAuthorizationForD2,
			);
			if (privacyViolations.length > 0) {
				return {
					ok: false,
					action: "resolve_direct",
					status: "blocked_privacy",
					retrySafe: false,
					violations: privacyViolations,
					effectiveAuthority,
					telemetry: makeTelemetry({ capabilitiesConsidered: resolvers.length }),
				};
			}

			try {
				const output = await match.execute(query, request.arguments);
				return {
					ok: true,
					action: "resolve_direct",
					status: "resolved_direct",
					retrySafe: match.intent === "read" && match.idempotent === true,
					payload: { resolverId: match.id, output },
					violations: [],
					effectiveAuthority,
					telemetry: makeTelemetry({
						capabilitiesConsidered: resolvers.length,
						capabilitiesInvoked: [`direct::${match.id}`],
					}),
				};
			} catch (err) {
				const safeRetry = match.intent === "read" && match.idempotent === true;
				return {
					ok: false,
					action: "resolve_direct",
					status: safeRetry ? "error" : "unknown_outcome",
					retrySafe: safeRetry,
					payload: { error: err instanceof Error ? err.message : String(err) },
					violations: [],
					effectiveAuthority,
					telemetry: makeTelemetry({
						capabilitiesConsidered: resolvers.length,
						capabilitiesInvoked: [`direct::${match.id}`],
					}),
				};
			}
		}

		case "retrieve": {
			// Retrieve is strictly read-only.
			const artifacts = ctx.verifiedArtifacts ?? [];
			const q = (request.capabilityId ?? request.query ?? "").trim().toLowerCase();
			const hit = artifacts.find(
				(a) =>
					a.artifactId.toLowerCase() === q ||
					a.description.toLowerCase().includes(q),
			);
			if (hit) {
				if (DATA_CLASS_RANK[hit.dataClass] > DATA_CLASS_RANK[resolved.effectiveDataClass] && hit.dataClass === "D3") {
					return {
						ok: false,
						action: "retrieve",
						status: "blocked_privacy",
						retrySafe: false,
						violations: [
							{
								code: "PRIVACY_D3_FORBIDDEN",
								detail: `Artifact "${hit.artifactId}" contains D3 data and cannot be surfaced into standard retrieval context.`,
							},
						],
						effectiveAuthority,
						telemetry: makeTelemetry({ capabilitiesConsidered: artifacts.length }),
					};
				}
				return {
					ok: true,
					action: "retrieve",
					status: "retrieved",
					retrySafe: true,
					payload: {
						source: "verified_artifact",
						artifactId: hit.artifactId,
						sha256: hit.sha256,
						capturedAt: hit.capturedAt,
						content: hit.content,
					},
					violations: [],
					effectiveAuthority,
					telemetry: makeTelemetry({
						capabilitiesConsidered: artifacts.length,
						capabilitiesInvoked: [`artifact::${hit.artifactId}`],
					}),
				};
			}
			return {
				ok: false,
				action: "retrieve",
				status: "abstained",
				retrySafe: true,
				payload: { reason: "No verified read-only artifact matched the retrieval query." },
				violations: [],
				effectiveAuthority,
				telemetry: makeTelemetry({ capabilitiesConsidered: artifacts.length }),
			};
		}

		case "invoke": {
			const capId = request.capabilityId?.trim() ?? "";
			const cap = ctx.catalog.capabilities.find((c) => c.id === capId);
			if (!cap) {
				return {
					ok: false,
					action: "invoke",
					status: "error",
					retrySafe: false,
					payload: { error: `Unknown capability "${capId}".` },
					violations: [],
					effectiveAuthority,
					telemetry: makeTelemetry(),
				};
			}

			const verdict = ctx.securityCore.verifyCapabilityForInvocation({
				capability: cap,
				peerCapabilities: ctx.catalog.capabilities,
				effectiveDataClass: resolved.effectiveDataClass,
				maxAuthorizedIntent: resolved.effectiveMaxIntent,
				requireZdrForPrivate: resolved.effectivePolicy.requireZdrForPrivate,
				explicitRemoteAuthorizationForD2: ctx.authority.explicitRemoteAuthorizationForD2,
			});

			const permissionTransparency = {
				runtimeBehaviorNotProvenByHash: true as const,
				declaredPermissions: verdict.declaredPermissions,
				enforcedPermissions: verdict.enforcedPermissions,
			};

			if (!verdict.allowed) {
				const isPrivacyOnly = verdict.violations.every((v) => v.code.startsWith("PRIVACY_"));
				return {
					ok: false,
					action: "invoke",
					status: isPrivacyOnly ? "blocked_privacy" : "blocked_security",
					retrySafe: false,
					violations: verdict.violations,
					securityFindings: verdict.securityFindings,
					permissionTransparency,
					effectiveAuthority,
					telemetry: makeTelemetry(),
				};
			}

			const spec = ctx.catalog.providers[cap.providerId];
			if (!spec || !ctx.pool) {
				return {
					ok: false,
					action: "invoke",
					status: "error",
					retrySafe: false,
					payload: { error: `No execution pool/provider configured for "${cap.providerId}".` },
					violations: [],
					securityFindings: verdict.securityFindings,
					permissionTransparency,
					effectiveAuthority,
					telemetry: makeTelemetry(),
				};
			}

			const poolRes = await ctx.pool.invoke({
				spec,
				capability: cap,
				args: request.arguments ?? {},
				verifyLive: (expected, live) => {
					if (!live) return { allowed: true };
					const liveVerdict = ctx.securityCore.verifyCapabilityForInvocation({
						capability: expected,
						liveDescriptor: live,
						peerCapabilities: ctx.catalog.capabilities,
						effectiveDataClass: resolved.effectiveDataClass,
						maxAuthorizedIntent: resolved.effectiveMaxIntent,
						requireZdrForPrivate: resolved.effectivePolicy.requireZdrForPrivate,
						explicitRemoteAuthorizationForD2: ctx.authority.explicitRemoteAuthorizationForD2,
					});
					return {
						allowed: liveVerdict.allowed,
						reason: liveVerdict.violations.map((v) => v.detail).join("; "),
					};
				},
			});

			return {
				ok: poolRes.ok,
				action: "invoke",
				status:
					poolRes.status === "executed"
						? "executed"
						: poolRes.status === "toctou_blocked"
							? "blocked_security"
							: poolRes.status === "unknown_outcome"
								? "unknown_outcome"
								: "error",
				retrySafe: poolRes.retrySafe,
				payload: poolRes.ok ? poolRes.payload : { error: poolRes.error },
				violations:
					poolRes.status === "toctou_blocked"
						? [
								{
									code: "SECURITY_MISSING_MANDATORY_CONTROL",
									detail: poolRes.error ?? "Live TOCTOU check failed.",
								},
							]
						: [],
				securityFindings: verdict.securityFindings,
				permissionTransparency,
				effectiveAuthority,
				telemetry: makeTelemetry({
					capabilitiesInvoked: poolRes.attempts > 0 ? [cap.id] : [],
				}),
			};
		}

		case "prepare_specialist": {
			if (ctx.authority.isWorker) {
				return {
					ok: false,
					action: "prepare_specialist",
					status: "blocked_authority",
					retrySafe: false,
					violations: [
						{
							code: "SECURITY_PERMISSION_MISMATCH",
							detail: "Delegated workers (IDU_WORKER=true) cannot prepare or spawn nested specialists (ONE ORCHESTRATOR RULE).",
						},
					],
					effectiveAuthority,
					telemetry: makeTelemetry(),
				};
			}

			const spec = request.specialist;
			if (!spec || !spec.harness || !spec.runId) {
				return {
					ok: false,
					action: "prepare_specialist",
					status: "error",
					retrySafe: false,
					payload: { error: "prepare_specialist requires specialist.harness and specialist.runId." },
					violations: [],
					effectiveAuthority,
					telemetry: makeTelemetry(),
				};
			}

			const capsule: PreparedWorkerCapsule = prepareWorkerCapsule({
				harness: spec.harness,
				runId: spec.runId,
				allowedMcps: spec.allowedMcps,
				allowEngramWrite: spec.allowEngramWrite,
				homeDir: spec.homeDir,
				iduHome: spec.iduHome,
			});

			return {
				ok: true,
				action: "prepare_specialist",
				status: "prepared",
				retrySafe: true,
				payload: {
					capsule,
				},
				violations: [],
				effectiveAuthority,
				telemetry: makeTelemetry({
					capabilitiesInvoked: [`specialist::${spec.harness}`],
				}),
			};
		}
	}
}

/**
 * Minimal, flat, stable opt-in MCP tool schema for `idu_do`.
 * Kept OUTSIDE canonical `TOOLS` in `src/mcp-server.ts` so:
 * - Default `canonical` profile keeps the exact 7 tools (< 9000 chars).
 * - Experimental `canonical+idu_do` profile exposes 7 + 1 tools.
 * - Experimental `idu_do_only` profile exposes EXCLUSIVELY `idu_do` (1 tool)
 *   to measure real tool-substitution savings rather than only additive bloat.
 */
export const IDU_DO_MCP_TOOL = {
	name: "idu_do",
	description:
		"Opt-in capability manager: resolve_direct, retrieve, discover, invoke (policy/hash gated), prepare_specialist (stock capsule).",
	inputSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: ["resolve_direct", "retrieve", "discover", "invoke", "prepare_specialist"],
				description: "Capability operation.",
			},
			task_id: { type: "string", description: "Task ID for experience ledger tracing." },
			query: { type: "string", description: "Intent query (discover/resolve_direct/retrieve)." },
			capability_id: { type: "string", description: "Canonical '<provider>::<name>' (invoke/retrieve)." },
			capability_ids: {
				type: "array",
				items: { type: "string" },
				description: "Batch IDs to inspect full schema (discover, max 5).",
			},
			provider_id: { type: "string", description: "Optional provider filter (discover)." },
			deterministic_only: { type: "boolean", description: "Force L0 deterministic discovery only." },
			arguments: { type: "object", description: "Structured arguments (invoke/resolve_direct)." },
			harness: { type: "string", description: "Target CLI harness (prepare_specialist)." },
			run_id: { type: "string", description: "Run ID (prepare_specialist)." },
			allowed_mcps: {
				type: "array",
				items: { type: "string" },
				description: "Selective MCP allowlist (prepare_specialist).",
			},
		},
		required: ["action"],
	},
} as const;

export function createDefaultControlPlaneAuthority(overrides?: Partial<ControlPlaneAuthority>): ControlPlaneAuthority {
	return {
		projectId: "default-project",
		floorDataClass: "D1",
		maxAllowedIntent: "read",
		policy: DEFAULT_ADVISOR_POLICY,
		explicitRemoteAuthorizationForD2: false,
		isWorker: process.env.IDU_WORKER === "true",
		autoEscalateDataFloorFromQuery: true,
		...overrides,
	};
}
