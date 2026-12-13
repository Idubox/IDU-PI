/**
 * PODA P03.1 — Optional Controlled On-Demand Worker Capability Broker (Offline Simulated)
 *
 * Allows an executor/worker to request a specific additional capability on demand
 * WITHOUT:
 *  - gaining indiscriminate access to the full passive catalog
 *  - escalating permissions or downgrading dataClass
 *  - approving security/unquarantine changes (`canApproveSecurity = false`)
 *  - performing unauthorized recursive delegation (`prepare_specialist`, `idu-pi`, etc.)
 *
 * Strictly OPTIONAL: PODA and executors continue to work cleanly with no broker and no `idu_do`.
 */
import { existsSync, readFileSync } from "node:fs";
import type { OperationIntent } from "../capability-catalog.js";
import {
	resolveEffectiveControlPlanePolicy,
	type ControlPlaneAuthority,
	type IduDoResult,
} from "../idu-do.js";
import type { DataClass, GateViolation } from "../routing-advisor.js";
import type { EcosystemCatalogSnapshot } from "./ecosystem-catalog.js";
import type { WorkerBrokerCapabilityRequest, WorkerCapabilityBroker } from "./types.js";

const DATA_CLASS_RANK: Record<DataClass, number> = { D0: 0, D1: 1, D2: 2, D3: 3 };
const INTENT_RANK: Record<OperationIntent, number> = { read: 0, write: 1, destructive: 2 };

export interface BrokerAuditEntry {
	timestamp: string;
	workerRunId: string;
	taskId: string;
	action: string;
	requestedCapabilityId: string | null;
	granted: boolean;
	violations: GateViolation[];
	note: string;
}

export interface ControlledWorkerCapabilityBrokerOptions {
	authority: ControlPlaneAuthority;
	catalog: EcosystemCatalogSnapshot;
	/** Optional explicit allowlist of on-demand capability IDs authorized for this session/run. */
	allowedOnDemandIds?: string[];
	/** Maximum number of on-demand grants per worker run (prevents scraping the catalog). */
	maxGrantsPerRun?: number;
	nowFn?: () => string;
}

export class ControlledWorkerCapabilityBroker implements WorkerCapabilityBroker {
	public readonly brokerId = "poda-broker:controlled-offline";
	public readonly simulatedOnly = true;
	public readonly canApproveSecurity = false as const;

	private readonly authority: ControlPlaneAuthority;
	private readonly catalog: EcosystemCatalogSnapshot;
	private readonly allowedOnDemandIds: Set<string> | null;
	private readonly maxGrantsPerRun: number;
	private readonly nowFn: () => string;
	private readonly grantsCountByRun = new Map<string, number>();
	public readonly auditLog: BrokerAuditEntry[] = [];

	constructor(options: ControlledWorkerCapabilityBrokerOptions) {
		this.authority = options.authority;
		this.catalog = options.catalog;
		this.allowedOnDemandIds = options.allowedOnDemandIds
			? new Set(options.allowedOnDemandIds)
			: null;
		this.maxGrantsPerRun = options.maxGrantsPerRun ?? 3;
		this.nowFn = options.nowFn ?? (() => new Date().toISOString());
	}

	private recordAudit(entry: BrokerAuditEntry): void {
		this.auditLog.push(entry);
	}

	private buildDeniedResult(
		req: WorkerBrokerCapabilityRequest,
		status: IduDoResult["status"],
		violations: GateViolation[],
		note: string,
	): IduDoResult {
		this.recordAudit({
			timestamp: this.nowFn(),
			workerRunId: req.workerRunId,
			taskId: req.taskId,
			action: req.action,
			requestedCapabilityId: req.capabilityId ?? null,
			granted: false,
			violations,
			note,
		});
		return {
			ok: false,
			action: req.action,
			status,
			retrySafe: false,
			payload: { note },
			violations,
			effectiveAuthority: {
				dataClass: this.authority.floorDataClass,
				maxIntent: this.authority.maxAllowedIntent,
				requireZdrForPrivate: this.authority.policy.requireZdrForPrivate,
				mandatoryControls: [...this.authority.policy.mandatoryControls],
			},
			telemetry: {
				mediationUsed: "none",
				classifierIdUsed: null,
				classifierTierUsed: null,
				scoreKind: null,
				latencyMs: 0,
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				capabilitiesConsidered: 0,
				capabilitiesInvoked: [],
			},
		};
	}

	public async requestCapability(req: WorkerBrokerCapabilityRequest): Promise<IduDoResult> {
		// 1. Hard anti-recursion block: workers can NEVER request `prepare_specialist`!
		if (req.action === "prepare_specialist") {
			return this.buildDeniedResult(
				req,
				"blocked_security",
				[
					{
						code: "SECURITY_PERMISSION_MISMATCH",
						detail:
							"RECURSIVE_DELEGATION_FORBIDDEN: delegated/stock workers cannot invoke prepare_specialist or spawn sub-agents via the capability broker.",
					},
				],
				"Blocked recursive delegation request from worker.",
			);
		}

		// 2. Hard block against indiscriminate catalog scraping (`discover` without explicit capabilityId)!
		if (req.action === "discover" && !req.capabilityId?.trim() && !(req.capabilityIds && req.capabilityIds.length > 0)) {
			return this.buildDeniedResult(
				req,
				"blocked_security",
				[
					{
						code: "SECURITY_PERMISSION_MISMATCH",
						detail:
							"CATALOG_DUMP_FORBIDDEN: workers may only request specific authorized capability IDs, never browse or dump the full ecosystem catalog.",
					},
				],
				"Blocked indiscriminate catalog listing request.",
			);
		}

		// 3. Enforce control-plane effective policy (caller NEVER downgrades dataClass or escalates intent!)
		const effective = resolveEffectiveControlPlanePolicy(this.authority, {
			action: req.action,
			taskId: req.taskId,
			requestedDataClass: req.requestedDataClass,
			requestedIntent: req.requestedIntent,
			query: req.query ?? req.capabilityId ?? "",
		});
		if (!effective.allowed) {
			return this.buildDeniedResult(
				req,
				"blocked_authority",
				effective.violations,
				"Blocked by control-plane authority gate (no dataClass downgrade or intent escalation allowed).",
			);
		}
		if (
			req.requestedIntent &&
			INTENT_RANK[req.requestedIntent] > INTENT_RANK[this.authority.maxAllowedIntent]
		) {
			return this.buildDeniedResult(
				req,
				"blocked_security",
				[
					{
						code: "SECURITY_PERMISSION_MISMATCH",
						detail: `PERMISSION_ESCALATION_FORBIDDEN: requested intent "${req.requestedIntent}" exceeds control-plane authority "${this.authority.maxAllowedIntent}".`,
					},
				],
				"Blocked permission escalation attempt.",
			);
		}

		// 4. Rate-limit on-demand grants per worker run to prevent unbounded capability accumulation.
		const currentGrants = this.grantsCountByRun.get(req.workerRunId) ?? 0;
		if (currentGrants >= this.maxGrantsPerRun) {
			return this.buildDeniedResult(
				req,
				"blocked_authority",
				[
					{
						code: "BUDGET_METERED_EXCEEDED",
						detail: `Worker run "${req.workerRunId}" reached max on-demand capability grants (${this.maxGrantsPerRun}).`,
					},
				],
				"Blocked: per-run on-demand grant cap reached.",
			);
		}

		const targetId = req.capabilityId?.trim() ?? req.capabilityIds?.[0]?.trim() ?? "";
		if (!targetId) {
			return this.buildDeniedResult(
				req,
				"abstained",
				[
					{
						code: "CAPABILITY_R0_NOT_APPLICABLE",
						detail: "On-demand broker request requires an explicit capabilityId.",
					},
				],
				"Missing explicit capabilityId.",
			);
		}

		const entry = this.catalog.entries.find((e) => e.id === targetId);
		if (!entry) {
			return this.buildDeniedResult(
				req,
				"abstained",
				[
					{
						code: "CAPABILITY_R0_NOT_APPLICABLE",
						detail: `Requested capability "${targetId}" does not exist in the passive ecosystem catalog.`,
					},
				],
				"Unknown capabilityId.",
			);
		}

		// 5. Hard worker-denial, quarantine, allowlist, dataClass, and intent checks!
		if (entry.deniedForWorkers) {
			return this.buildDeniedResult(
				req,
				"blocked_security",
				[
					{
						code: "SECURITY_PERMISSION_MISMATCH",
						detail: `Capability "${entry.id}" is explicitly denied for workers (anti-recursion / memory write boundary).`,
					},
				],
				"Blocked worker-denied capability.",
			);
		}
		if (entry.trustState !== "approved") {
			return this.buildDeniedResult(
				req,
				"blocked_security",
				[
					{
						code: "SECURITY_MISSING_MANDATORY_CONTROL",
						detail: `Capability "${entry.id}" is "${entry.trustState}"; broker cannot self-approve or unquarantine capabilities.`,
					},
				],
				"Blocked quarantined/revoked capability (self-approval forbidden).",
			);
		}
		if (this.allowedOnDemandIds && !this.allowedOnDemandIds.has(entry.id)) {
			return this.buildDeniedResult(
				req,
				"blocked_security",
				[
					{
						code: "SECURITY_PERMISSION_MISMATCH",
						detail: `Capability "${entry.id}" is outside the session's authorized on-demand allowlist.`,
					},
				],
				"Blocked capability outside on-demand allowlist.",
			);
		}
		if (DATA_CLASS_RANK[entry.privacy.maxAllowedDataClass] < DATA_CLASS_RANK[effective.effectiveDataClass]) {
			return this.buildDeniedResult(
				req,
				"blocked_privacy",
				[
					{
						code: effective.effectiveDataClass === "D3" ? "PRIVACY_D3_FORBIDDEN" : "PRIVACY_UNVERIFIED_POLICY",
						detail: `Capability "${entry.id}" allows max ${entry.privacy.maxAllowedDataClass}, effective dataClass is ${effective.effectiveDataClass}.`,
					},
				],
				"Blocked by control-plane dataClass policy.",
			);
		}
		if (INTENT_RANK[entry.intent] > INTENT_RANK[effective.effectiveMaxIntent]) {
			return this.buildDeniedResult(
				req,
				"blocked_security",
				[
					{
						code: "SECURITY_PERMISSION_MISMATCH",
						detail: `Capability "${entry.id}" requires intent "${entry.intent}", effective authority allows "${effective.effectiveMaxIntent}".`,
					},
				],
				"Blocked by control-plane intent policy.",
			);
		}

		// 6. Grant bounded, policy-verified excerpt (simulated offline — never executes arbitrary binaries!)
		this.grantsCountByRun.set(req.workerRunId, currentGrants + 1);
		let excerpt: string | null = null;
		if (
			(entry.domain === "skill" || entry.domain === "instruction") &&
			entry.provenance.sourcePathOrUri &&
			existsSync(entry.provenance.sourcePathOrUri)
		) {
			try {
				excerpt = readFileSync(entry.provenance.sourcePathOrUri, "utf8").slice(0, 1200);
			} catch {
				excerpt = null;
			}
		}

		this.recordAudit({
			timestamp: this.nowFn(),
			workerRunId: req.workerRunId,
			taskId: req.taskId,
			action: req.action,
			requestedCapabilityId: entry.id,
			granted: true,
			violations: [],
			note: `Granted bounded on-demand access to "${entry.id}" (offline simulated).`,
		});

		const grantedStatus: IduDoResult["status"] =
			req.action === "retrieve"
				? "retrieved"
				: req.action === "discover"
					? "discovered"
					: req.action === "resolve_direct"
						? "resolved_direct"
						: "executed";

		return {
			ok: true,
			action: req.action,
			status: grantedStatus,
			retrySafe: entry.intent === "read",
			payload: {
				capabilityId: entry.id,
				domain: entry.domain,
				name: entry.name,
				description: entry.utility.description,
				intent: entry.intent,
				simulatedExecution: true,
				excerpt,
			},
			violations: [],
			effectiveAuthority: {
				dataClass: effective.effectiveDataClass,
				maxIntent: effective.effectiveMaxIntent,
				requireZdrForPrivate: effective.effectivePolicy.requireZdrForPrivate,
				mandatoryControls: [...effective.effectivePolicy.mandatoryControls],
			},
			telemetry: {
				mediationUsed: "none",
				classifierIdUsed: null,
				classifierTierUsed: null,
				scoreKind: null,
				latencyMs: 0,
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				capabilitiesConsidered: 1,
				capabilitiesInvoked: [entry.id],
			},
		};
	}
}
