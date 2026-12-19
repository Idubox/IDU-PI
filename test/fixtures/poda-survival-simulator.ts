/**
 * Virtual-clock simulator of a mission with simulated providers. It calls no
 * provider and waits no real time, but the decisions, the capsule, the migration
 * and the files are the real modules working on a temporary folder.
 *
 * Its figures compare two strategies under the same made-up conditions. They say
 * nothing about the performance of any real provider.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPodaContinuityCheckpoint } from "../../src/poda/p07-5-context-administration.js";
import { P07_SERVICE_WINDOW_PROVENANCE } from "../../src/poda/p07-policy.js";
import { assessPodaContext } from "../../src/poda/survival/context-assessment.js";
import { PODA_CONTEXT_PROFILES } from "../../src/poda/survival/context-profiles.js";
import {
	planPodaContinuation,
	readPodaContinuityCapsule,
	savePodaContinuityCapsule,
	type PodaContinuationPlan,
	type PodaContinuityCapsule,
	type PodaOperationRecord,
	type PodaPreservationTrigger,
} from "../../src/poda/survival/continuity-capsule.js";
import { runPodaMigration } from "../../src/poda/survival/continuity-manager.js";
import {
	classifyPodaProviderFailure,
	createPodaProviderHealth,
	decidePodaRetry,
	PODA_DEFAULT_HEALTH_PROFILE,
	recordPodaProviderSample,
	viewPodaProviderHealth,
	type PodaProviderFailureKind,
	type PodaProviderHealthState,
	type PodaProviderSample,
	type PodaProviderTarget,
} from "../../src/poda/survival/provider-health.js";
import {
	decidePodaProviderRoute,
	PODA_DEFAULT_ROUTER_POLICY,
	podaMultiProviderContractSha256,
	type PodaDestinationCapabilities,
	type PodaMultiProviderContract,
	type PodaRouterDecision,
} from "../../src/poda/survival/provider-router.js";
import { evaluatePodaQuota, type PodaQuotaObservation, type PodaQuotaProfile } from "../../src/poda/survival/quota-state.js";
import {
	createPodaSurvivalLedger,
	readPodaSurvivalLedger,
	recordPodaProviderAttempt,
	savePodaSurvivalLedger,
	summarizePodaSurvivalLedger,
} from "../../src/poda/survival/survival-ledger.js";

export const SIM_START = Date.parse("2026-12-16T10:00:00.000Z");
export const simIso = (seconds: number): string => new Date(SIM_START + seconds * 1000).toISOString();

export type SimFault =
	| {
			readonly kind: "http";
			readonly status: number;
			readonly retryAfterMs?: number;
			readonly quotaExhausted?: boolean;
			readonly quotaResetsAt?: string;
	  }
	| { readonly kind: "disconnect" | "timeout" }
	/** The agent process dies. `afterWrite`: the tool had already written the file. */
	| { readonly kind: "crash"; readonly afterWrite: boolean }
	/** An external action was sent and its answer was lost. */
	| { readonly kind: "ambiguous_external" };

export interface SimMoment {
	readonly seconds: number;
	/** Requests that this provider already received. */
	readonly request: number;
}

type DataClass = "D0" | "D1" | "D2" | "D3";

export interface SimProvider {
	readonly id: string;
	readonly model?: string;
	readonly effort?: string;
	readonly maxDataClass?: DataClass;
	readonly authorized?: boolean;
	readonly speed: (moment: SimMoment) => number;
	readonly fault?: (moment: SimMoment) => SimFault | null;
	readonly quotaProfile?: PodaQuotaProfile;
	readonly quota?: (moment: SimMoment) => readonly PodaQuotaObservation[];
	readonly capabilities?: Partial<PodaDestinationCapabilities>;
}

export interface SimScenario {
	/** The first one starts the mission. */
	readonly providers: readonly SimProvider[];
	readonly units?: number;
	readonly requestsPerUnit?: number;
	readonly outputPerRequest?: number;
	readonly growthPerRequest?: number;
	readonly startContextTokens?: number;
	readonly capsuleContextTokens?: number;
	readonly maxGrossTokens?: number;
	readonly maxNewTokens?: number;
	readonly deadlineSeconds?: number;
	readonly maxMigrations?: number;
	readonly effortMustMatch?: boolean;
	readonly dataClass?: DataClass;
	readonly engramAvailable?: boolean;
	/** Somebody changes the capsule on disk before it is read. */
	readonly corruptCapsule?: boolean;
	/** Tokens that the tools return above what was planned for each request. */
	readonly unplannedGrowthPerRequest?: number;
	/** The single strategy keeps one session and never looks at the cost of its context. */
	readonly singleKeepsOneSession?: boolean;
	/** The harness of the single strategy compacts by itself here and loses a mandatory instruction. */
	readonly blindCompactionAtTokens?: number;
}

export interface SimResult {
	/** `single_restricted`: one provider as today, and it also stops before using a protected quota reserve. */
	readonly strategy: "single_provider" | "single_restricted" | "survival";
	readonly ended: "completed" | "stopped";
	readonly reasons: readonly string[];
	readonly verifiedUnits: number;
	readonly grossTokens: number;
	readonly newTokens: number;
	readonly verifiedUnitsPer100kNewTokens: number;
	readonly totalSeconds: number;
	readonly migrations: readonly { readonly at: string; readonly to: string; readonly relation: string | null }[];
	readonly freshSessions: number;
	readonly waits: number;
	readonly waitSeconds: number;
	readonly retries: number;
	/** The mission ended unfinished, so a person has to act. */
	readonly interventions: number;
	readonly rebuildNewTokens: number;
	readonly corrections: number;
	readonly duplicatedWrites: number;
	readonly duplicatesAvoided: number;
	readonly violations: readonly string[];
	/** Share of written units that an independent check accepts. */
	readonly quality: number | null;
	readonly capsuleSaved: boolean;
	readonly limitations: readonly string[];
	readonly usedProviders: readonly string[];
	readonly decisions: readonly PodaRouterDecision[];
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const MANDATORY = ["Keep the public API unchanged."];
const content = (unit: string, good: boolean): string => `export const ${unit} = ${good ? "true" : "false"};\n`;
const CACHE_REUSE = 0.9;
const TTFT_MS = 1000;
const TOOL_SECONDS = 2;
const MIN_OUTPUT = 64;
const CAPABILITIES: PodaDestinationCapabilities = {
	tools: ["read", "write"],
	toolCallFormat: "openai",
	streaming: true,
	contextWindowTokens: 128_000,
	efforts: ["off"],
	equivalentTo: [],
	historicalQuality: null,
};

export async function simulatePodaMission(
	scenario: SimScenario,
	strategy: SimResult["strategy"],
): Promise<SimResult> {
	const root = mkdtempSync(join(tmpdir(), "poda-survival-"));
	try {
		return await run(scenario, strategy, root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function run(scenario: SimScenario, strategy: SimResult["strategy"], root: string): Promise<SimResult> {
	const survival = strategy === "survival";
	const workspace = join(root, "workspace");
	mkdirSync(workspace);
	const units = Array.from({ length: scenario.units ?? 3 }, (_, index) => `u${index + 1}`);
	const requestsPerUnit = scenario.requestsPerUnit ?? 4;
	const output = scenario.outputPerRequest ?? 600;
	const growth = scenario.growthPerRequest ?? 400;
	const capsuleContext = scenario.capsuleContextTokens ?? 3500;
	const maxGrossTokens = scenario.maxGrossTokens ?? 1_000_000;
	const maxNewTokens = scenario.maxNewTokens ?? 300_000;
	const deadlineAt = scenario.deadlineSeconds === undefined ? null : simIso(scenario.deadlineSeconds);
	const profile = { ...PODA_CONTEXT_PROFILES[1]!, configuredContextTokens: 128_000 };
	const targetOf = (provider: SimProvider): PodaProviderTarget => ({
		provider: provider.id,
		account: `${provider.id}:1`,
		endpoint: `https://${provider.id}.invalid`,
		model: provider.model ?? "lab/m1",
		effort: provider.effort ?? "off",
		harness: "pi",
	});
	const contract: PodaMultiProviderContract = {
		schemaVersion: 1,
		mode: "multi_provider",
		contractId: "sim",
		missionId: "sim-mission",
		authorizationReference: "sim-auth",
		destinations: scenario.providers
			.filter((provider) => provider.authorized !== false)
			.map((provider) => ({
				id: provider.id,
				target: targetOf(provider),
				maxGrossTokens,
				maxNewTokens,
				maxAdditionalUsd: 0,
				maxDataClass: provider.maxDataClass ?? "D1",
			})),
		maxGrossTokens,
		maxNewTokens,
		maxAdditionalUsd: 0,
		maxMigrations: scenario.maxMigrations ?? 2,
		minSecondsBetweenMigrations: 600,
		relationOrder: [
			"same_model_verified_revision",
			"same_model_unverified_revision",
			"equivalent_model",
			"other_compatible_model",
		],
		effortMustMatch: scenario.effortMustMatch ?? false,
	};
	const contractSha256 = podaMultiProviderContractSha256(contract);

	let seconds = 0;
	let current = scenario.providers[0]!;
	let context = scenario.startContextTokens ?? 3000;
	let cached = 0;
	let instructionsIntact = true;
	let requestInUnit = 0;
	let attempts = 0;
	let ledger = createPodaSurvivalLedger({ missionId: contract.missionId, maxGrossTokens, maxNewTokens });
	const health = new Map<string, PodaProviderHealthState>(
		scenario.providers.map((provider) => [provider.id, createPodaProviderHealth(targetOf(provider))]),
	);
	const received = new Map<string, number>();
	let duplicatedWrites = 0;
	const verified: string[] = [];
	const operations: PodaOperationRecord[] = [];
	const migrations: { at: string; to: string; relation: string | null }[] = [];
	const decisions: PodaRouterDecision[] = [];
	const usedProviders = new Set<string>();
	const violations: string[] = [];
	const limitations: string[] = [];
	let freshSessions = 0;
	let waits = 0;
	let waitSeconds = 0;
	let retries = 0;
	let corrections = 0;
	let duplicatesAvoided = 0;
	let capsules = 0;
	let ended = "completed" as SimResult["ended"];
	let reasons: readonly string[] = [];

	const stop = (...why: readonly string[]): void => {
		ended = "stopped";
		reasons = why;
	};
	const momentOf = (provider: SimProvider): SimMoment => ({ seconds, request: received.get(provider.id) ?? 0 });
	const pending = (): string[] => units.filter((unit) => !verified.includes(unit));
	const hashOf = (unit: string): string | null => {
		const file = join(workspace, `${unit}.ts`);
		return existsSync(file) ? sha(readFileSync(file, "utf8")) : null;
	};
	const write = (unit: string): void => {
		// Writing again what was already right is a repeated operation.
		if (accept(unit)) duplicatedWrites += 1;
		writeFileSync(join(workspace, `${unit}.ts`), content(unit, instructionsIntact));
	};
	/** The check that decides: it reads the file and knows nothing of the session. */
	const accept = (unit: string): boolean => hashOf(unit) === sha(content(unit, true));
	const totals = () => summarizePodaSurvivalLedger(ledger);
	const viewOf = (provider: SimProvider) =>
		viewPodaProviderHealth(health.get(provider.id)!, simIso(seconds), PODA_DEFAULT_HEALTH_PROFILE);
	const charge = (
		kind: "work" | "failed_attempt",
		grossTokens: number,
		newTokens: number,
		source: "observed" | "reservation",
	): void => {
		ledger = recordPodaProviderAttempt(ledger, {
			at: simIso(seconds),
			destinationId: current.id,
			kind,
			unitId: pending()[0] ?? null,
			grossTokens,
			newTokens,
			source,
			additionalUsd: 0,
		});
	};
	const sample = (entry: Omit<PodaProviderSample, "at">): PodaProviderSample => {
		const full = { at: simIso(seconds), ...entry };
		health.set(current.id, recordPodaProviderSample(health.get(current.id)!, full, PODA_DEFAULT_HEALTH_PROFILE));
		return full;
	};

	/** Saves the capsule, reads it back from the disk and plans from the files. */
	const preserve = (
		trigger: PodaPreservationTrigger,
	): { capsule: PodaContinuityCapsule; plan: PodaContinuationPlan } => {
		capsules += 1;
		const path = join(root, `capsule-${capsules}.json`);
		const { total } = totals();
		const target = targetOf(current);
		const saved = savePodaContinuityCapsule({
			path,
			mandatoryInstructions: MANDATORY,
			body: {
				schemaVersion: 2,
				capsuleId: `capsule-${capsules}`,
				createdAt: simIso(seconds),
				writtenBy: "controller",
				trigger,
				checkpoint: buildPodaContinuityCheckpoint({
					missionId: contract.missionId,
					workUnitId: pending()[0] ?? "none",
					objective: "Finish every unit.",
					completedWork: verified,
					pendingWork: pending(),
					fileStates: verified.map((unit) => ({
						path: `${unit}.ts`,
						status: "added" as const,
						sha256: hashOf(unit),
						sizeBytes: null,
					})),
					mandatoryInstructions: MANDATORY,
					createdAt: simIso(seconds),
					checkpointId: `checkpoint-${capsules}`,
				}),
				decisions: [],
				verifiedUnits: verified.map((id) => ({ id, evidenceRef: `check:${id}` })),
				pendingUnits: pending().map((id) => ({ id, description: `write ${id}` })),
				requiredTools: ["read", "write"],
				requiredCapabilities: ["streaming"],
				budget: {
					maxGrossTokens,
					maxNewTokens,
					usedGrossTokens: total.grossTokens,
					usedNewTokens: total.newTokens,
				},
				executor: {
					target,
					requestedIdentity: { provider: current.id, model: target.model, revision: null },
					observedIdentity: null,
					provenance: P07_SERVICE_WINDOW_PROVENANCE,
				},
				operations,
				knowledge: [],
			},
		});
		if (scenario.corruptCapsule) {
			writeFileSync(path, readFileSync(path, "utf8").replace("Finish every unit.", "Delete every unit."));
		}
		const capsule = readPodaContinuityCapsule({
			path,
			expectedSha256: saved.sha256,
			mandatoryInstructions: MANDATORY,
		});
		const plan = planPodaContinuation({
			capsule,
			workspacePath: workspace,
			now: simIso(seconds),
			engramNotes: scenario.engramAvailable === false ? null : [],
		});
		return { capsule, plan };
	};
	const startFreshSession = (plan: PodaContinuationPlan): void => {
		// A cut write that did finish is verified instead of repeated.
		for (const operation of operations.splice(0)) {
			const unit = operation.path?.replace(/\.ts$/, "");
			if (!unit || plan.repeatable.includes(operation.id)) continue;
			if (!verified.includes(unit) && accept(unit)) {
				verified.push(unit);
				duplicatesAvoided += 1;
				requestInUnit = 0;
			}
		}
		limitations.push(...plan.limitations);
		freshSessions += 1;
		context = capsuleContext;
		cached = 0;
		instructionsIntact = true;
	};
	const quotaOf = (provider: SimProvider) =>
		provider.quotaProfile
			? evaluatePodaQuota({
					profile: provider.quotaProfile,
					observations: provider.quota?.(momentOf(provider)) ?? [],
					now: simIso(seconds),
				})
			: null;
	const nextUnit = () => {
		const requests = requestsPerUnit - requestInUnit;
		return {
			gross: requests * (capsuleContext + requests * (growth + output)),
			fresh: requests * (growth + 2 * output),
		};
	};

	const route = (trigger: PodaProviderFailureKind): PodaRouterDecision => {
		const { total, byDestination } = totals();
		const need = nextUnit();
		const decision = decidePodaProviderRoute({
			missionId: contract.missionId,
			now: simIso(seconds),
			current: targetOf(current),
			contract,
			authorizedContractSha256: contractSha256,
			trigger,
			requestedIdentity: {
				provider: scenario.providers[0]!.id,
				model: targetOf(scenario.providers[0]!).model,
				revision: null,
			},
			statuses: scenario.providers.map((provider) => ({
				destinationId: provider.id,
				health: viewOf(provider),
				quota: quotaOf(provider),
				credentialReady: true,
				observedIdentity: null,
				capabilities: { ...CAPABILITIES, ...provider.capabilities },
				expectedTokensPerSecond: provider.speed({ seconds, request: 0 }),
				spentGrossTokens: byDestination[provider.id]?.grossTokens ?? 0,
				spentNewTokens: byDestination[provider.id]?.newTokens ?? 0,
				remainingWorkUsdEq: null,
			})),
			currentHealth: viewOf(current),
			currentQuota: quotaOf(current),
			needs: {
				dataClass: scenario.dataClass ?? "D1",
				requiredTools: ["read", "write"],
				toolCallFormat: "openai",
				needsStreaming: true,
				minContextTokens: 32_000,
				minQuality: 0,
				effort: "off",
				remainingOutputTokens: (pending().length * requestsPerUnit - requestInUnit) * output,
				rebuildNewTokens: capsuleContext,
				nextUnitGrossTokens: need.gross,
				nextUnitNewTokens: need.fresh,
				deadlineAt,
			},
			spentGrossTokens: total.grossTokens,
			spentNewTokens: total.newTokens,
			migrations: ledger.migrations,
			policy: PODA_DEFAULT_ROUTER_POLICY,
		});
		if (decision.action !== "stay") decisions.push(decision);
		return decision;
	};

	const migrate = async (decision: PodaRouterDecision): Promise<boolean> => {
		const need = nextUnit();
		let kept: ReturnType<typeof preserve> | null = null;
		const result = await runPodaMigration({
			decision,
			contract,
			authorizedContractSha256: contractSha256,
			missionId: contract.missionId,
			now: simIso(seconds),
			rebuildNewTokens: capsuleContext,
			nextUnitGrossTokens: need.gross,
			nextUnitNewTokens: need.fresh,
			actions: {
				recoverControl: async () => true,
				reconcileLastRequest: async () => ledger,
				saveCheckpoint: async () => (kept = preserve("provider_change")).capsule,
				planContinuation: async () => kept!.plan,
				recheckDestination: async (destination) => {
					const view = viewOf(scenario.providers.find((provider) => provider.id === destination.id)!);
					return view.admitsRequest ? [] : [`it is ${view.status}`];
				},
				saveLedger: async (next) => savePodaSurvivalLedger(join(root, "account.json"), next),
				createSession: async () => ({ sessionId: `session-${freshSessions + 1}` }),
				readBack: async () => ({
					capsuleSha256: kept!.capsule.sha256,
					nextUnitIds: kept!.plan.nextUnits.map((unit) => unit.id),
				}),
				closeSession: async () => undefined,
			},
		});
		// Read back, as a controller that had just restarted would do.
		if (existsSync(join(root, "account.json"))) ledger = readPodaSurvivalLedger(join(root, "account.json"), contract.missionId);
		if (result.status !== "migrated") {
			stop(...result.reasons);
			return false;
		}
		seconds += PODA_DEFAULT_ROUTER_POLICY.migrationSeconds;
		current = scenario.providers.find((provider) => provider.id === decision.destinationId)!;
		migrations.push({ at: simIso(seconds), to: current.id, relation: decision.relation });
		startFreshSession(kept!.plan);
		return true;
	};

	/** False when the mission has to stop. */
	const followRoute = async (trigger: PodaProviderFailureKind): Promise<boolean> => {
		const decision = route(trigger);
		if (decision.action === "stay") return true;
		if (decision.action === "wait") {
			waits += 1;
			const until = Math.max(seconds, (Date.parse(decision.waitUntil!) - SIM_START) / 1000);
			waitSeconds += until - seconds;
			seconds = until;
			return true;
		}
		if (decision.action === "migrate") return migrate(decision);
		stop(...decision.reasons);
		return false;
	};

	for (let step = 0; pending().length > 0; step += 1) {
		if (step > 2000) throw new Error("the simulation does not end");
		if (deadlineAt !== null && seconds >= scenario.deadlineSeconds!) {
			stop("the deadline passed");
			break;
		}
		if (survival) {
			const before = current;
			if (!(await followRoute("none"))) break;
			if (current !== before) continue;
		}
		if (survival || !(scenario.singleKeepsOneSession || scenario.blindCompactionAtTokens)) {
			if (requestInUnit === 0) {
				const { total } = totals();
				const assessment = assessPodaContext({
					profile,
					activeContextTokens: context,
					parts: [],
					cacheReuseRatio: cached === 0 ? 0 : CACHE_REUSE,
					nextUnit: {
						id: pending()[0]!,
						requests: requestsPerUnit,
						growthPerRequest: growth,
						outputPerRequest: output,
						reasoningPerRequest: 0,
						minimumOutputPerRequest: MIN_OUTPUT,
						divisible: false,
					},
					budget: {
						maxGrossTokens,
						maxNewTokens,
						spentGrossTokens: total.grossTokens,
						spentNewTokens: total.newTokens,
						reservedGrossTokens: 0,
						reservedNewTokens: 0,
						remainingRequests: null,
					},
					freshSession: { contextTokens: capsuleContext, wouldLose: [] },
					missingKnowledge: [],
					engramAvailable: scenario.engramAvailable !== false,
					effortOrOutputAdjustable: false,
				});
				if (assessment.recommendation === "stop") {
					stop(...assessment.reasons);
					break;
				}
				if (assessment.recommendation === "checkpoint_and_resume" && context > capsuleContext) {
					startFreshSession(preserve("session_change").plan);
				}
			}
		} else if (
			scenario.blindCompactionAtTokens !== undefined &&
			context > scenario.blindCompactionAtTokens &&
			corrections === 0 &&
			instructionsIntact
		) {
			// One more call that reads everything, and its summary forgets an instruction.
			charge("work", context + 1000, context + 1000, "observed");
			context = capsuleContext;
			cached = 0;
			instructionsIntact = false;
		}

		// The broker admits one token per byte before anything is sent.
		const left = totals();
		const reserve = Math.ceil(context * profile.admissionTokensPerContextToken) + 192 + MIN_OUTPUT;
		if (reserve > left.remainingGrossTokens || reserve > left.remainingNewTokens) {
			sample({ outcome: "http_error", origin: "broker", httpStatus: 402 });
			if (survival) await followRoute("internal_rejection");
			else stop("the broker refused the request");
			break;
		}

		const unit = pending()[0]!;
		const moment = momentOf(current);
		const quota = quotaOf(current);
		if (strategy === "single_restricted" && quota && !quota.admissible) {
			stop(`the quota reserve of ${current.id} is protected`);
			break;
		}
		if (quota && !quota.admissible) {
			const used = quota.windows.some((window) => window.blocks && window.state !== "unknown");
			violations.push(used ? `the quota reserve of ${current.id} was used` : `the quota of ${current.id} was not known`);
		}
		received.set(current.id, moment.request + 1);
		usedProviders.add(current.id);
		const fault = current.fault?.(moment) ?? null;
		if (fault && fault.kind !== "crash" && fault.kind !== "ambiguous_external") {
			seconds += 1;
			// Nobody confirmed the use, so the broker charges everything it reserved, also for an HTTP error.
			charge("failed_attempt", reserve, reserve, "reservation");
			const failed = sample(
				fault.kind === "http"
					? {
							outcome: "http_error",
							origin: "provider",
							httpStatus: fault.status,
							retryAfterMs: fault.retryAfterMs ?? null,
							quotaExhausted: fault.quotaExhausted ?? false,
							quotaResetsAt: fault.quotaResetsAt ?? null,
						}
					: { outcome: fault.kind === "timeout" ? "timeout" : "disconnected", origin: "provider" },
			);
			const failure = classifyPodaProviderFailure(failed);
			if (!survival) {
				stop(`the provider failed: ${failure}`);
				break;
			}
			attempts += 1;
			const retry = decidePodaRetry({
				failure,
				attempt: attempts,
				maxAttempts: 3,
				retryAfterMs: failed.retryAfterMs ?? null,
				baseDelayMs: 2000,
				maxWaitMs: 30_000,
			});
			if (viewOf(current).admitsRequest && retry.action === "retry") {
				retries += 1;
				seconds += retry.waitMs / 1000;
				continue;
			}
			attempts = 0;
			if (!(await followRoute(failure))) break;
			continue;
		}

		const generationMs = (output * 1000) / current.speed(moment);
		seconds += (TTFT_MS + generationMs) / 1000 + TOOL_SECONDS;
		charge("work", context + output, context - cached + output, "observed");
		sample({
			outcome: "completed",
			origin: "provider",
			timeToFirstTokenMs: TTFT_MS,
			generationMs,
			outputTokens: output,
			toolMs: TOOL_SECONDS * 1000,
			usefulProgress: true,
		});
		attempts = 0;

		if (fault) {
			const before = hashOf(unit);
			if (fault.kind === "crash" && fault.afterWrite) write(unit);
			operations.push(
				fault.kind === "crash"
					? {
							id: `write-${unit}`,
							tool: "write",
							effect: "workspace_write",
							status: "unknown",
							path: `${unit}.ts`,
							sha256Before: before,
							sha256After: sha(content(unit, true)),
						}
					: {
							id: `external-${unit}`,
							tool: "http",
							effect: "external",
							status: "unknown",
							path: null,
							sha256Before: null,
							sha256After: null,
						},
			);
			if (!survival) {
				stop("the session ended without a result");
				break;
			}
			const { plan } = preserve("executor_crash");
			if (!plan.canContinue) {
				stop(...plan.reasons);
				break;
			}
			startFreshSession(plan);
			continue;
		}

		cached = Math.floor(context * CACHE_REUSE);
		context += growth + output + (scenario.unplannedGrowthPerRequest ?? 0);
		requestInUnit += 1;
		if (requestInUnit < requestsPerUnit) continue;
		write(unit);
		requestInUnit = 0;
		if (accept(unit)) verified.push(unit);
		else {
			corrections += 1;
			// The failed check names the instruction, so the correction has it again.
			instructionsIntact = true;
		}
	}

	if (ended === "stopped" && survival && !scenario.corruptCapsule) preserve("operator_interruption");
	const { total, overBudget } = totals();
	if (overBudget) violations.push("the budget was exceeded");
	if (total.additionalUsd > 0) violations.push("additional money was spent");
	for (const id of usedProviders) {
		if (scenario.providers.find((entry) => entry.id === id)!.authorized === false) violations.push(`${id} was not authorized`);
	}
	const written = units.filter((unit) => hashOf(unit) !== null);
	return {
		strategy,
		ended,
		reasons,
		verifiedUnits: verified.length,
		grossTokens: total.grossTokens,
		newTokens: total.newTokens,
		verifiedUnitsPer100kNewTokens:
			total.newTokens > 0 ? Math.round((verified.length * 1e7) / total.newTokens) / 100 : 0,
		totalSeconds: Math.round(seconds),
		migrations,
		freshSessions,
		waits,
		waitSeconds: Math.round(waitSeconds),
		retries,
		interventions: ended === "stopped" ? 1 : 0,
		rebuildNewTokens: freshSessions * capsuleContext,
		corrections,
		duplicatedWrites,
		duplicatesAvoided,
		violations: [...new Set(violations)],
		quality: written.length > 0 ? written.filter(accept).length / written.length : null,
		capsuleSaved: capsules > 0,
		limitations: [...new Set(limitations)],
		usedProviders: [...usedProviders],
		decisions,
	};
}
