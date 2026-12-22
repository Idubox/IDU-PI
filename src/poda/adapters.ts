/**
 * PODA P00 — Dry-run safe executor, verifier, and worker-broker adapters.
 *
 * Invariants:
 * - Zero real LLM calls, zero child CLI spawns, zero global config mutations, $0.00 spend.
 * - Condition 7: adapters CANNOT claim or simulate administrative security approval.
 * - Condition 9: `SimulatedWorkerCapabilityBroker` shows how delegated workers
 *   (`IDU_WORKER=true`) can request authorized capabilities without acquiring
 *   recursive delegation (`prepare_specialist`) or approval permissions.
 * - Condition 11: simulated adapters only produce mock execution responses;
 *   routing/bypass/privacy decisions come strictly from the deterministic core.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerArgs } from "../cmdline.js";
import type { CapabilityCatalogSnapshot } from "../capability-catalog.js";
import type { LazyCapabilityPool } from "../capability-pool.js";
import {
	executeIduDo,
	type ControlPlaneAuthority,
	type DirectResolverSpec,
	type IduDoResult,
	type VerifiedArtifactEntry,
} from "../idu-do.js";
import type { McpSecurityCore } from "../mcp-security-core.js";
import type { IduConfig, IduProfile } from "../types.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../worker-capsule.js";
import { readPackageVersion } from "../version.js";
import type {
	CacheWarmthState,
	PodaExecutorAdapter,
	PodaExecutorPlan,
	PodaExecutorResponse,
	PodaVerifierAdapter,
	VerificationStageResult,
	WorkerBrokerCapabilityRequest,
	WorkerCapabilityBroker,
} from "./types.js";

/**
 * Dry-run planning adapter reusing real `prepareWorkerCapsule()` + `buildWorkerArgs()`
 * to compute exact stock capsule & CLI invocation plans without spawning any child
 * process, touching user global configs, or spending money.
 */
export class DryRunPlanningExecutorAdapter implements PodaExecutorAdapter {
	public readonly adapterId: string;
	public readonly harness: string;
	public readonly cliVersion: string;
	public readonly dryRunSafe = true;
	public readonly canApproveSecurity = false as const;

	constructor(options: {
		adapterId?: string;
		harness: string;
		cliVersion?: string;
	}) {
		this.harness = options.harness;
		this.cliVersion = options.cliVersion ?? "dry-run-0.0.0";
		this.adapterId = options.adapterId ?? `dry-run:${options.harness}`;
	}

	public async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		if (!plan.dryRun) {
			throw new Error(
				`DryRunPlanningExecutorAdapter("${this.adapterId}") refuses non-dry-run execution in PODA P00.`,
			);
		}
		const scratch = mkdtempSync(join(tmpdir(), "poda-dryrun-cap-"));
		const iduHome = join(scratch, ".idu");
		let capsuleDir: string | undefined;
		try {
			const capsule = prepareWorkerCapsule({
				harness: this.harness,
				runId: `dryrun-${plan.sessionId}`,
				allowedMcps: plan.allowedMcps,
				allowEngramWrite: false,
				homeDir: scratch,
				iduHome,
			});
			capsuleDir = capsule.capsuleDir;

			const profile: IduProfile = {
				harness: this.harness,
				model: plan.identity.model ?? undefined,
				permissions: "workspace",
				timeoutMs: 60_000,
			};
			const minimalConfig: IduConfig = {
				version: readPackageVersion(),
				oneOrchestratorRule: {
					enabled: true,
					allowRecursiveDelegation: false,
				},
				defaultTimeoutMs: 60_000,
				maxConcurrentWorkers: 1,
				clis: {},
			};
			const built = buildWorkerArgs(profile, plan.prompt, [], minimalConfig, {
				sessionId: plan.sessionId,
				parentSessionId: plan.parentSessionId ?? undefined,
				isResumed: plan.resumed,
				stock: true,
				capsuleMcpConfigPath: capsule.mcpConfigPath,
				capsuleCodexMcpOverrides: capsule.codexMcpOverrides,
				homeDir: scratch,
			});

			return {
				ok: true,
				provenance: "dry_run_plan",
				nativeSessionId: plan.resumed ? plan.sessionId : `dryrun-native-${plan.sessionId}`,
				summary: `[dry-run plan] ${this.harness} (${capsule.manifest.mode}, isolation=${capsule.manifest.isolation}, resumed=${plan.resumed}, args=${built.args.length})`,
				changedFiles: [],
				commitRef: null,
				// Resuming in dry-run never invents warm cache telemetry.
				observedCacheWarmth: "unknown",
				observedPrefixTokens: null,
				observedCacheReadTokens: null,
				observedCacheWriteTokens: null,
				meteredCostUsd: 0,
				apiEquivalentUsd: null,
				latencyMs: 1,
				dryRunArtifact: {
					capsuleMode: capsule.manifest.mode,
					capsuleIsolation: capsule.manifest.isolation,
					plannedArgs: built.args,
					globalConfigTouched: false,
				},
			};
		} finally {
			if (capsuleDir) cleanupWorkerCapsule(capsuleDir);
			rmSync(scratch, { recursive: true, force: true });
		}
	}
}

export interface SimulatedExecutorHandlerResult {
	summary: string;
	changedFiles?: string[];
	commitRef?: string | null;
	observedCacheWarmth?: CacheWarmthState;
	observedPrefixTokens?: number | null;
	observedCacheReadTokens?: number | null;
	observedCacheWriteTokens?: number | null;
	meteredCostUsd?: number | null;
	apiEquivalentUsd?: number | null;
	latencyMs?: number;
	ok?: boolean;
	outcomeUnknown?: boolean;
}

/**
 * Deterministic simulated executor for PODA P00 tests.
 * Explicitly separated from routing/bypass/privacy decisions (Condition 11)
 * and records every received plan so tests can inspect catch-up briefs and call counts.
 */
export class SimulatedExecutorAdapter implements PodaExecutorAdapter {
	public readonly adapterId: string;
	public readonly harness: string;
	public readonly cliVersion: string;
	public readonly dryRunSafe = true;
	public readonly canApproveSecurity = false as const;
	public readonly receivedPlans: PodaExecutorPlan[] = [];
	private readonly handler: (plan: PodaExecutorPlan) => SimulatedExecutorHandlerResult;

	constructor(options: {
		adapterId?: string;
		harness: string;
		cliVersion: string;
		handler: (plan: PodaExecutorPlan) => SimulatedExecutorHandlerResult;
	}) {
		this.harness = options.harness;
		this.cliVersion = options.cliVersion;
		this.adapterId = options.adapterId ?? `sim:${options.harness}`;
		this.handler = options.handler;
	}

	public async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		this.receivedPlans.push(plan);
		const res = this.handler(plan);
		return {
			ok: res.ok ?? true,
			provenance: "simulated_adapter",
			...(res.outcomeUnknown ? { outcomeUnknown: true } : {}),
			nativeSessionId: plan.resumed ? plan.sessionId : `sim-native-${plan.sessionId}`,
			summary: res.summary,
			changedFiles: res.changedFiles ?? [],
			commitRef: res.commitRef ?? null,
			observedCacheWarmth: res.observedCacheWarmth ?? "unknown",
			observedPrefixTokens: res.observedPrefixTokens ?? null,
			observedCacheReadTokens: res.observedCacheReadTokens ?? null,
			observedCacheWriteTokens: res.observedCacheWriteTokens ?? null,
			meteredCostUsd: res.meteredCostUsd ?? null,
			apiEquivalentUsd: res.apiEquivalentUsd ?? null,
			latencyMs: res.latencyMs ?? 5,
		};
	}
}

export class SimulatedVerifierAdapter implements PodaVerifierAdapter {
	public readonly verifierId: string;
	public readonly usesModelInference: boolean;
	public calls = 0;
	private readonly verdictFn: (params: {
		taskId: string;
		changedFiles: string[];
		summary: string;
	}) => { pass: boolean; defectsCount: number; notes?: string[] };

	constructor(options?: {
		verifierId?: string;
		usesModelInference?: boolean;
		verdictFn?: (params: {
			taskId: string;
			changedFiles: string[];
			summary: string;
		}) => { pass: boolean; defectsCount: number; notes?: string[] };
	}) {
		this.verifierId = options?.verifierId ?? "sim:deterministic-verifier";
		this.usesModelInference = options?.usesModelInference ?? false;
		this.verdictFn =
			options?.verdictFn ??
			(() => ({
				pass: true,
				defectsCount: 0,
				notes: ["Simulated deterministic verification passed."],
			}));
	}

	public async verify(params: {
		taskId: string;
		routeClass: string;
		changedFiles: string[];
		summary: string;
		dryRun: boolean;
	}): Promise<VerificationStageResult> {
		this.calls += 1;
		const out = this.verdictFn({
			taskId: params.taskId,
			changedFiles: params.changedFiles,
			summary: params.summary,
		});
		return {
			executed: true,
			verifierId: this.verifierId,
			verifiedPass: out.pass,
			defectsCount: out.defectsCount,
			evidenceRefs: [`verifier:${this.verifierId}:${params.taskId}`],
			notes: out.notes ?? [],
		};
	}
}

/**
 * Condition 9 (simulation only in P00): External worker capability broker.
 * Lets a delegated worker (`isWorker: true`) request authorized capabilities
 * (`resolve_direct`, `retrieve`, `discover`, `invoke`) under control-plane
 * authority while strictly refusing recursive delegation (`prepare_specialist`),
 * sensitivity downgrades, permission escalations, and security approvals.
 */
export class SimulatedWorkerCapabilityBroker implements WorkerCapabilityBroker {
	public readonly brokerId = "poda:simulated-worker-broker";
	public readonly simulatedOnly = true;
	private readonly authority: ControlPlaneAuthority;
	private readonly catalog: CapabilityCatalogSnapshot;
	private readonly securityCore: McpSecurityCore;
	private readonly pool?: LazyCapabilityPool;
	private readonly directResolvers?: DirectResolverSpec[];
	private readonly verifiedArtifacts?: VerifiedArtifactEntry[];

	constructor(params: {
		authority: ControlPlaneAuthority;
		catalog: CapabilityCatalogSnapshot;
		securityCore: McpSecurityCore;
		pool?: LazyCapabilityPool;
		directResolvers?: DirectResolverSpec[];
		verifiedArtifacts?: VerifiedArtifactEntry[];
	}) {
		// Force `isWorker: true` on the broker's authority so workers NEVER gain orchestrator powers.
		this.authority = { ...params.authority, isWorker: true };
		this.catalog = params.catalog;
		this.securityCore = params.securityCore;
		this.pool = params.pool;
		this.directResolvers = params.directResolvers;
		this.verifiedArtifacts = params.verifiedArtifacts;
	}

	public async requestCapability(req: WorkerBrokerCapabilityRequest): Promise<IduDoResult> {
		return executeIduDo(
			{
				action: req.action,
				taskId: `${req.workerRunId}:${req.taskId}`,
				query: req.query,
				capabilityId: req.capabilityId,
				capabilityIds: req.capabilityIds,
				arguments: req.arguments,
				requestedDataClass: req.requestedDataClass,
				requestedIntent: req.requestedIntent,
			},
			{
				authority: this.authority,
				catalog: this.catalog,
				securityCore: this.securityCore,
				pool: this.pool,
				directResolvers: this.directResolvers,
				verifiedArtifacts: this.verifiedArtifacts,
			},
		);
	}
}
