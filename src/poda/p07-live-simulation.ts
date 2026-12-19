/**
 * PODA P07.3 — offline simulation of the full four-task-run P07-A loop with
 * fake dependencies. This module is deliberately separate from the operational
 * `runP07LiveBlock` entry: simulation runtime/clock/collector/executor objects
 * can only be supplied here and every result is marked OFFLINE_SIMULATION with
 * `liveExecutionPerformed: false`.
 */
import { join } from "node:path";
import type { QuotaSnapshot } from "../types.js";
import {
	P07_A_BUDGET,
	P07_A_POLICY,
	P07_MANDATORY_CONTROLS,
	P07_MODEL_REVISION_OBSERVATION,
	P07_PROFILES,
	P07_SERVICE_WINDOW_PROVENANCE,
	evaluateP07TaskRunUsage,
	type P07ProfileId,
	type P07TaskId,
	type P07TaskRunUsage,
} from "./p07-policy.js";
import {
	P07_APPROVED_CONTROL_ANCHORS,
	type P07ApprovedControlAnchors,
} from "./p07-approved-controls.js";
import {
	captureP07FrozenControlIntegrity,
	computeP07ActivePolicySha256,
	computeP07BudgetSha256,
} from "./p07-control-integrity.js";
import type { P07LiveHostContext } from "./p07-host-controls.js";
import type { P07IsolationObservation } from "./p07-isolation.js";
import {
	evaluateP07LiveRunOutcome,
	executeP07LiveBlockEngine,
	type P07LiveActivePolicy,
	type P07LiveAuthorization,
	type P07LiveBlockResult,
	type P07LiveBlockRuntime,
	type P07LiveProviderBinding,
	type P07LiveTaskRunExecution,
	type P07LiveTaskRunResult,
} from "./p07-live-runner.js";
import {
	evaluatePodaBudgetCaps,
	loadPodaBudgetLedgerOrThrow,
	recordPodaBudgetUsageDelta,
	savePodaBudgetLedger,
} from "./poda-budget-ledger.js";
import type {
	P07CommandCodeCatalogEvidence,
	P07PiAssistantResponseMetadata,
} from "./p07-service-identity.js";

export interface P07LiveSimulationTaskRun {
	readonly grossTokens?: number;
	readonly newTokens?: number;
	readonly generativeProcesses?: number;
	readonly nativeActivityEvents?: number;
	readonly additionalUsd?: number;
	readonly providerShortPp?: number;
	readonly providerWeeklyPp?: number;
	readonly verifiedPass?: boolean;
	readonly processTermination?: string;
	readonly controlFailureReasons?: readonly string[];
	readonly budgetViolations?: readonly string[];
	readonly elapsedMs?: number;
	readonly responseMetadata?: readonly P07PiAssistantResponseMetadata[];
}

export interface P07LiveSimulationParams {
	readonly rootDir: string;
	readonly startIso?: string;
	readonly taskRuns: readonly P07LiveSimulationTaskRun[];
	readonly catalogSequence?: readonly P07CommandCodeCatalogEvidence[];
	readonly quotaSequence?: readonly QuotaSnapshot[];
	readonly approvedAnchors?: P07ApprovedControlAnchors;
	readonly hostContext?: P07LiveHostContext;
}

export function buildP07SimulationEffectiveIsolation(
	observedAt: string,
): P07IsolationObservation {
	return {
		schemaVersion: 1,
		observedAt,
		preferredMode: "effective_process_isolation",
		configCapsuleIsolation: "stock_with_residuals",
		dockerDesktop: {
			installed: true,
			cliAvailable: true,
			daemonAvailable: true,
			serverVersion: "29.7.2",
			osType: "linux",
			architecture: "x86_64",
			contextName: "desktop-linux",
			existingImageCount: 5,
			reusableForEffectiveIsolation: true,
			inventoryNote: "offline simulation fixture",
		},
		effectiveProcessIsolation: {
			active: true,
			runtime: "docker",
			imageDigestPinned: true,
			nonRootUser: true,
			readOnlyRootFilesystem: true,
			workspaceOnlyMount: true,
			networkDisabled: true,
			oraclePathNotMounted: true,
			credentialsNotMounted: true,
			noNewPrivileges: true,
			capabilitiesDropped: true,
			hostProcessNamespaceIsolated: true,
			childTerminationVerified: true,
			negativeProbePassed: true,
			negativeProbe: {
				fakeSecretNamesLeaked: [],
				oracleReadable: false,
				otherAccountArtifactReadable: false,
				hostProcessTreeAccessible: false,
				credentialsReadable: false,
				probeMode: "container_runtime",
			},
			details: ["offline simulation fixture"],
		},
	};
}

export function buildP07SimulationCatalogEvidence(
	nowIso: string,
	overrides: Partial<P07CommandCodeCatalogEvidence> = {},
): P07CommandCodeCatalogEvidence {
	return {
		sourceUrl: "https://api.commandcode.ai/provider/v1/models",
		fetchedAt: nowIso,
		httpStatus: 200,
		modelPresent: true,
		model: {
			id: "deepseek/deepseek-v4.1-flash",
			object: "model",
			created: 1797289925,
			owned_by: "command-code",
			name: "DeepSeek V4.1 Flash (latest)",
			context_length: 1_000_000,
			supported_endpoints: ["/chat/completions", "/responses", "/messages"],
			aliases: [],
			behaviorProfile: "standard-v1",
			reasoningEfforts: ["off", "low", "high", "max"],
			rawSha256: "simulation-catalog-raw-sha",
			stableSha256: "simulation-catalog-stable-sha",
		},
		dataCount: 116,
		explicitRevisionFieldPaths: [],
		hasExplicitRevisionMetadata: false,
		error: null,
		...overrides,
	};
}

function buildSimulationQuotaSnapshot(nowIso: string): QuotaSnapshot {
	return {
		source: "cmdc",
		harness: "commandcode",
		billingModel: "plan",
		plan: null,
		meters: {
			plan: {
				id: "plan",
				label: "offline simulated CommandCode plan",
				windows: {
					"5h": {
						remainingPercent: 80,
						resetsAt: null,
						resetsInSeconds: null,
						windowSeconds: null,
					},
					week: {
						remainingPercent: 85,
						resetsAt: null,
						resetsInSeconds: null,
						windowSeconds: null,
					},
				},
			},
		},
		capturedAt: nowIso,
		stale: false,
		unknownReason: null,
	};
}

export async function runP07LiveBlockSimulation(
	params: P07LiveSimulationParams,
): Promise<P07LiveBlockResult> {
	const startIso = params.startIso ?? "2026-12-14T23:00:00.000Z";
	let clockMs = Date.parse(startIso);
	const activePolicy: P07LiveActivePolicy = {
		policyVersion: "p07a-policy/v2-simulation",
		status: "active",
		liveExecutionAuthorized: true,
		unknownRevisionServiceWindowAllowed: true,
		serviceWindowRulesAccepted: true,
		acknowledgesUnobservableSilentUpdate: true,
		noPromotionFromServiceWindowExperiences: true,
		serviceWindowProvenance: P07_SERVICE_WINDOW_PROVENANCE,
		descriptiveAnalysisOnly: true,
		mandatoryControls: [...P07_MANDATORY_CONTROLS],
		taskOrders: P07_A_POLICY.tasks.orders,
		turnsPerTaskRun: 2,
		budget: P07_A_BUDGET,
	};
	const isolation = buildP07SimulationEffectiveIsolation(startIso);
	const hostContext: P07LiveHostContext =
		params.hostContext ?? {
			schemaVersion: 1,
			observedAt: startIso,
			observedHeadCommitSha: "a".repeat(40),
			headCommitObservationError: null,
			piVersion: { observed: true, version: "1.10.0", source: "simulation", error: null },
			commandCodeCliVersion: { observed: true, version: "1.96.2", source: "simulation", error: null },
			commandCodeConfig: {
				observed: true,
				sha256: "c".repeat(64),
				source: "simulation",
				error: null,
			},
			commandCodeCredential: {
				available: true,
				source: "simulation",
				parentEnvHasCommandCodeApiKey: false,
			},
			credentialEnvIsolation: { isolated: true, forbiddenKeysDetected: [] },
			isolation,
		};
	const snapshot = captureP07FrozenControlIntegrity();
	const fixtureAnchors: P07ApprovedControlAnchors =
		params.approvedAnchors ?? {
			...P07_APPROVED_CONTROL_ANCHORS,
			approvedActivePolicyHashes: [computeP07ActivePolicySha256(activePolicy)],
		};
	const authorization: P07LiveAuthorization = {
		authorizationReference: "simulation-only-auth",
		runId: "p07-a-simulation",
		operator: "simulation-operator",
		authorizedAt: startIso,
		policyVersion: activePolicy.policyVersion,
		commitSha: "a".repeat(40),
		policySha256: computeP07ActivePolicySha256(activePolicy),
		budgetSha256: computeP07BudgetSha256(),
		profileManifestFingerprints: snapshot.profileManifestFingerprints,
		skillSha256: snapshot.skillSha256,
		verifierSha256: snapshot.verifierSha256,
		hostConfigSha256: hostContext.commandCodeConfig.sha256 ?? "",
	};
	const providerBinding: P07LiveProviderBinding = {
		accountLabel: "cc-simulation",
		subscriptionLabel: "commandcode-simulation",
		credentialEnvIsolationVerified: true,
		harnessVersion: "1.10.0",
		tariffVerifiedAt: startIso,
	};
	let catalogCalls = 0;
	let quotaCalls = 0;
	const catalogAt = (call: number): P07CommandCodeCatalogEvidence => {
		const seq = params.catalogSequence;
		if (seq && seq.length > 0) {
			return seq[Math.min(call, seq.length - 1)];
		}
		return buildP07SimulationCatalogEvidence(new Date(clockMs).toISOString());
	};
	const quotaAt = (call: number): QuotaSnapshot => {
		const seq = params.quotaSequence;
		if (seq && seq.length > 0) {
			return seq[Math.min(call, seq.length - 1)];
		}
		return buildSimulationQuotaSnapshot(new Date(clockMs).toISOString());
	};
	let taskRunIndex = 0;
	const runtime: P07LiveBlockRuntime = {
		mode: "OFFLINE_SIMULATION",
		nowIso: () => new Date(clockMs).toISOString(),
		nowMs: () => clockMs,
		collectCatalog: async () => catalogAt(catalogCalls++),
		readQuota: async () => quotaAt(quotaCalls++),
		resolveApiKey: () => "simulation-fake-key-never-real",
		executeTaskRun: async (runParams): Promise<P07LiveTaskRunExecution> => {
			const input = params.taskRuns[taskRunIndex] ?? {};
			taskRunIndex += 1;
			const elapsedMs = Math.max(1, input.elapsedMs ?? 10);
			clockMs += elapsedMs;
			const taskId = runParams.layout.taskId;
			const profileId = runParams.layout.profileId;
			let ledger = loadPodaBudgetLedgerOrThrow(runParams.ledgerPath);
			if (!ledger) throw new Error("simulation ledger missing");
			const startUsage = ledger.usage;
			const grossTokens = input.grossTokens ?? 1000;
			const newTokens = input.newTokens ?? 400;
			const generativeProcesses = input.generativeProcesses ?? 2;
			const nativeActivityEvents = input.nativeActivityEvents ?? 2;
			const additionalUsd = input.additionalUsd ?? 0;
			const providerShortPp = input.providerShortPp ?? 0.2;
			const providerWeeklyPp = input.providerWeeklyPp ?? 0.1;
			ledger = recordPodaBudgetUsageDelta(ledger, {
				turnsStarted: 2,
				generativeProcesses,
				grossTokens,
				newTokens,
				nativeActivityEvents,
				additionalUsd,
				providerUsagePpDelta: {
					commandcode: { shortPp: providerShortPp, weeklyPp: providerWeeklyPp },
				},
			});
			ledger = {
				...ledger,
				usage: {
					...ledger.usage,
					wallClockMs: Math.max(ledger.usage.wallClockMs, clockMs - runParams.blockStartedAtMs),
				},
			};
			savePodaBudgetLedger(runParams.ledgerPath, ledger, new Date(clockMs).toISOString());
			const usage: P07TaskRunUsage = {
				taskId,
				profileId,
				turns: 2,
				generativeProcesses,
				grossTokens,
				newTokens,
				wallClockMs: elapsedMs,
				nativeActivityEvents,
				additionalUsd,
				providerUsagePp: {
					commandcode: { shortPp: providerShortPp, weeklyPp: providerWeeklyPp },
				},
			};
			const controlFailures = [...(input.controlFailureReasons ?? [])];
			const budgetViolations =
				input.budgetViolations ??
				[
					...evaluateP07TaskRunUsage(usage),
					...evaluatePodaBudgetCaps(ledger.usage, P07_A_BUDGET, "commandcode"),
				];
			if (budgetViolations.length > 0) controlFailures.push(...budgetViolations);
			const outcome = evaluateP07LiveRunOutcome({
				verifiedPass: input.verifiedPass ?? true,
				processTermination: input.processTermination ?? "completed",
				controlFailureReasons: controlFailures,
				accountingComplete: true,
				metadataConsistent: true,
				isolationEffective: runParams.isolationEffective,
				budgetWithinCaps: budgetViolations.length === 0,
				quotaHealthy: true,
				remainingPairPending: runParams.remainingPairPending,
			});
			const orderIndex = taskRunIndex;
			const result = {
				schemaVersion: 1,
				mode: "LIVE",
				provenance: P07_SERVICE_WINDOW_PROVENANCE,
				taskId,
				profileId,
				runId: `simulation-${taskId}-${profileId}`,
				orderIndex,
				executorId: "offline-simulation-executor",
				effectiveManifest: {} as unknown,
				turns: [],
				verification: {} as unknown,
				instrumentation: { activity: {} as unknown, cache: {} as unknown },
				shadowProposals: [],
				usage,
				budgetViolations,
				controlFailureReasons: [...new Set(controlFailures)],
				outcome,
				notes: [
					"Offline simulation task-run stub; no real model inference, worker or filesystem execution occurred.",
				],
			} as unknown as P07LiveTaskRunResult;
			const ledgerSnapshot = loadPodaBudgetLedgerOrThrow(runParams.ledgerPath)!;
			return {
				result,
				usageSnapshot: usage,
				responseMetadata: [...(input.responseMetadata ?? [])],
				ledgerSnapshot,
			};
		},
	};
	try {
		return await executeP07LiveBlockEngine({
			options: {
				rootDir: params.rootDir,
				budgetActivated: true,
				authorization,
				activePolicy,
				observedRevision: P07_MODEL_REVISION_OBSERVATION,
				providerBinding,
				quotaControlPlane: {
					dir: join(params.rootDir, "quota"),
					account: providerBinding.accountLabel,
				},
			},
			hostContext,
			runtime,
			approvedAnchors: fixtureAnchors,
		});
	} catch (err) {
		throw err;
	}
}
