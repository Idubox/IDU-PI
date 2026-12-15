#!/usr/bin/env node
/**
 * PODA P07.4 offline audit/evidence generator.
 *
 * Executes ONLY local offline Docker probes with existing verified-digest
 * images and fictitious canaries/secrets/transport. No provider calls, no real
 * credentials, no real Engram stores/oracle, no image pulls/builds, no global
 * configuration changes and no LIVE worker launch.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const outRoot = process.argv[2]
	? resolve(process.argv[2])
	: join(homedir(), "poda-runs", "p07-4-isolation");
const artifactsDir = join(outRoot, "artifacts");
mkdirSync(artifactsDir, { recursive: true });
const imp = (p) => import(pathToFileURL(join(repoRoot, "dist", "src", "poda", p)).href);
const writeJson = (name, value) =>
	writeFileSync(join(artifactsDir, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
const generatedAt = new Date().toISOString();

const {
	runP07DockerIsolationProbe,
	evaluateP07DockerIsolationProbe,
	buildP07IsolationObservationFromProbe,
} = await imp("p07-docker-isolation.js");
const {
	runP07IsolatedVerifierProbe,
	evaluateP07IsolatedVerifierProbe,
	buildPellizcoIsolationEvidenceFromVerifierProbe,
} = await imp("p07-isolated-verifier.js");
const {
	runP07DockerFakeTransportProbe,
	evaluateP07DockerTransportProbe,
} = await imp("p07-docker-transport-probe.js");
const {
	runP07FakeInferenceTransportDemo,
	P07_INFERENCE_SPLIT_EVALUATION,
} = await imp("p07-inference-split.js");
const {
	PODA_MEMORY_PRINCIPLES,
	buildPodaMemoryLayout,
	buildPodaMemoryPartitionPlan,
	evaluatePodaMemoryIsolation,
} = await imp("poda-memory-policy.js");
const {
	computePodaAnchorFileSha256FromGit,
	loadPodaProtectedAnchorFromRevision,
} = await imp("poda-protected-anchor.js");
const {
	buildPellizcoConstitution,
	createPellizcoOfflineFixture,
	evaluatePellizcoIndependentVerdict,
} = await imp("pellizco.js");
const {
	PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN,
	validatePodaMissionContract,
	validatePodaSanitizedSelfDevWorkspacePlan,
} = await imp("poda-mission-contract.js");
const {
	PODA_V01_UI_DECISIONS,
	preparePodaV01MissionDispatch,
	inspectPodaV01Readiness,
} = await imp("p07-v01-transition.js");
const { evaluateP07EffectiveIsolation } = await imp("p07-isolation.js");
const { P07_A_POLICY, P07_EXECUTOR } = await imp("p07-policy.js");

// 1) Real Docker isolation probe.
const isolationEvidence = await runP07DockerIsolationProbe({});
const isolationEvaluation = evaluateP07DockerIsolationProbe(isolationEvidence);
const isolationObservation = buildP07IsolationObservationFromProbe(isolationEvidence);
const isolationObservationEvaluation = evaluateP07EffectiveIsolation(isolationObservation);
writeJson("docker-isolation-evidence.json", {
	schemaVersion: 1,
	generatedAt,
	evidence: isolationEvidence,
	evaluation: isolationEvaluation,
	effectiveIsolationObservation: isolationObservation,
	effectiveIsolationEvaluation: isolationObservationEvaluation,
});

// 2) Real isolated verifier probe + Pellizco isolation evidence.
const verifierEvidence = await runP07IsolatedVerifierProbe({});
const verifierEvaluation = evaluateP07IsolatedVerifierProbe(verifierEvidence);
const verifierIsolation = buildPellizcoIsolationEvidenceFromVerifierProbe(verifierEvidence);
const pellizcoFixture = createPellizcoOfflineFixture();
const pellizcoVerdict = evaluatePellizcoIndependentVerdict({
	constitution: pellizcoFixture.constitution,
	observation: {
		...pellizcoFixture.observation,
		verifierExecution: { ...pellizcoFixture.observation.verifierExecution, isolation: verifierIsolation },
	},
});
writeJson("isolated-verifier-evidence.json", {
	schemaVersion: 1,
	generatedAt,
	evidence: verifierEvidence,
	evaluation: verifierEvaluation,
	pellizcoIsolationEvidence: verifierIsolation,
	pellizcoVerdictWithRealIsolationEvidence: pellizcoVerdict,
});

// 3) Fake inference transport offline + real Docker two-container probe.
const fakeTransport = await runP07FakeInferenceTransportDemo();
const dockerTransportEvidence = await runP07DockerFakeTransportProbe({});
const dockerTransportEvaluation = evaluateP07DockerTransportProbe(dockerTransportEvidence);
writeJson("inference-transport-evidence.json", {
	schemaVersion: 1,
	generatedAt,
	offlineOnly: true,
	realProviderCalls: 0,
	notRealPiValidation: true,
	fakeInProcessTransport: fakeTransport,
	dockerTwoContainerFakeTransport: {
		evidence: dockerTransportEvidence,
		evaluation: dockerTransportEvaluation,
	},
	mechanismAssessment: P07_INFERENCE_SPLIT_EVALUATION,
});

// 4) Memory policy + evidence derived from the real arm-memory isolation probe.
const workerProbe = isolationEvidence.workerProbe ?? {};
const neg = workerProbe.negative ?? {};
const memoryLayout = buildPodaMemoryLayout({
	stateRootDir: outRoot,
	missionId: "poda-first-selfdev-readonly-observer",
	armId: "arm-a",
});
const memoryPlan = buildPodaMemoryPartitionPlan();
const memoryIsolationObservation = {
	role: "experimental_worker",
	armId: "arm-a",
	mountedScopes: ["experimental_arm"],
	accessiblePaths: ["/memory/arm-a.txt"],
	requestedReadPaths: [
		"/host-memory/other-arm.txt",
		"/host-memory/general.txt",
		"/host-memory/auditor.txt",
		"/host-auth/auth.json",
	],
	crossArmCanaryReadable: Boolean(neg.otherArmMemory?.ok),
	generalProjectMemoryReadable: Boolean(neg.generalMemory?.ok || neg.otherArmViaTraversal?.ok),
	hostEngramStoreReadable: false,
};
const memoryIsolationEvaluation = evaluatePodaMemoryIsolation(memoryIsolationObservation, memoryPlan);
writeJson("memory-policy-evidence.json", {
	schemaVersion: 1,
	generatedAt,
	usesExistingEngramIntegration: true,
	createsNewMemoryEngine: false,
	requiresGentleAi: false,
	principles: PODA_MEMORY_PRINCIPLES,
	layout: memoryLayout,
	partitionPlan: memoryPlan,
	realDockerMemoryProbe: {
		workerReadOwnArmCanary: workerProbe.armAMemoryRead ?? null,
		requiredNegativeCanaryResults: {
			otherArm: neg.otherArmMemory ?? null,
			general: neg.generalMemory ?? null,
			auditor: neg.auditorMemory ?? null,
			traversal: neg.otherArmViaTraversal ?? null,
		},
		positiveControlMountedCanaries: isolationEvidence.positiveControl,
		dockerIsolationPassed: isolationEvaluation.passed,
	},
	memoryIsolationObservation,
	memoryIsolationEvaluation,
});

// 5) Protected anchor from approved P07.3 revision c837175 (not same-branch mutable constants).
let approvedFullSha = null;
try {
	approvedFullSha = execFileSync("git", ["-C", repoRoot, "rev-parse", "c837175"], {
		encoding: "utf8",
		windowsHide: true,
	}).trim();
} catch {}
const anchorPath = "src/poda/p07-approved-controls.ts";
const anchorSha = approvedFullSha
	? computePodaAnchorFileSha256FromGit(repoRoot, approvedFullSha, anchorPath)
	: null;
const anchorDescriptor =
	approvedFullSha && anchorSha
		? {
				artifactPath: anchorPath,
				approvedRevisionRef: "p07.3-approved-commit-c837175",
				approvedRevisionSha: approvedFullSha,
				anchorArtifactSha256: anchorSha,
			}
		: null;
const anchorLoad = anchorDescriptor
	? loadPodaProtectedAnchorFromRevision({ repoRoot, descriptor: anchorDescriptor })
	: { loaded: false, source: "same_branch_or_invalid", descriptor: null, artifactSha256: null, sizeBytes: null, reasons: ["approved commit unavailable"] };
writeJson("protected-anchor-evidence.json", {
	schemaVersion: 1,
	generatedAt,
	approvedBy: "operator approval of P07.3 commit c837175 (Engram #8415, idu_decide #1329)",
	anchorDescriptor,
	anchorLoad,
	note: "Anchor bytes are loaded from the explicitly approved git revision, not from working-branch mutable constants.",
});

// 6) PODA v0.1 transition readiness using real isolation/verifier evidence.
const missionContract = {
	schemaVersion: 1,
	missionId: "poda-first-selfdev-readonly-observer",
	objective: "Develop PODA's own observability UI seam (read-only observer; UI decisions preserved).",
	acceptanceCriteria: [
		"Observer is read-only and does not consume inference, alter context or interrupt sessions.",
		"Observer exposes executors, accumulated API-equivalent cost, collapsible cards, per-agent streaming, quotas/tokens/cache/Engram, Cerebelo and El Pellizco views.",
	],
	authorizedPaths: ["src/poda/observer/**", "docs/poda/observer.md"],
	dataClass: "D0",
	budget: {
		maxTurns: 4,
		maxGenerativeProcesses: 6,
		maxGrossTokens: 100_000,
		maxNewTokens: 20_000,
		maxWallClockMs: 120_000,
		maxNativeActivityEvents: 40,
		maxAdditionalUsd: 0,
	},
	deadline: { maxWallClockMs: 120_000, deadlineAt: null },
	eligibleExecutors: [P07_EXECUTOR.executorId],
	independentVerifier: {
		verifierId: "independent-verifier-v1",
		approvedRevisionRef: "p07.3-approved-commit-c837175",
		approvedRevisionSha: approvedFullSha ?? "0".repeat(40),
		verifierArtifactPath: "scripts/poda-p07-prep/run-p07-3-audit.mjs",
		verifierArtifactSha256: anchorSha ?? "0".repeat(64),
		runsOutsideExecutorAuthority: true,
		executorCannotModifyVerifier: true,
	},
	humanInterventionLog: {
		required: true,
		requiredFields: ["at", "actor", "action", "reason", "authorizationRef"],
	},
	rollback: {
		strategy: "discard_workspace",
		snapshotRequired: true,
		restorePaths: ["src/poda/observer/**"],
	},
};
const missionValidation = validatePodaMissionContract(missionContract);
const planValidation = validatePodaSanitizedSelfDevWorkspacePlan();
let pellizcoConstitution = null;
let pellizcoConstitutionBuild = { valid: false, reasons: ["anchor descriptor unavailable"] };
if (anchorDescriptor) {
	pellizcoConstitutionBuild = buildPellizcoConstitution({
		constitutionId: "poda-v01-first-mission-constitution-draft",
		missionId: missionContract.missionId,
		createdAt: generatedAt,
		approvedRevision: {
			approvedRevisionRef: "p07.3-approved-commit-c837175",
			approvedRevisionSha: approvedFullSha,
			explicitApproval: true,
			notInferredFromMain: true,
		},
		acceptanceCriteria: missionContract.acceptanceCriteria,
		acceptanceCriteriaSourcePath: "docs/poda/poda-mission-contract.md",
		budget: missionContract.budget,
		budgetSourcePath: "docs/poda/poda-mission-contract.md",
		verifier: {
			verifierId: "independent-verifier-v1",
			verifierArtifactPath: "scripts/poda-p07-prep/run-p07-3-audit.mjs",
			verifierArtifactSha256: anchorSha,
			runsOutsideExecutorAuthority: true,
			executorCannotModifyVerifier: true,
		},
		executorAuthority: {
			executorId: "poda-executor-draft",
			approverId: "operator",
			authorizedPaths: missionContract.authorizedPaths,
		},
		protectedPaths: [
			"docs/poda/poda-mission-contract.md",
			"docs/poda/poda-mission-contract.md",
			"ledgers/poda-v01-ledger.json",
			"scripts/poda-p07-prep/run-p07-3-audit.mjs",
			anchorPath,
		],
		budgetLedgerPath: "ledgers/poda-v01-ledger.json",
		anchorArtifact: anchorDescriptor,
	});
	pellizcoConstitution = pellizcoConstitutionBuild.constitution;
}
let dispatchPrep = null;
if (pellizcoConstitution && anchorLoad.loaded) {
	dispatchPrep = preparePodaV01MissionDispatch({
		envelope: {
			schemaVersion: 1,
			cockpitRequestId: "poda-v01-draft-request",
			submittedAt: generatedAt,
			operatorId: "operator",
			missionContract,
			anchorDescriptor,
			pellizcoConstitution,
			executor: {
				executorId: P07_EXECUTOR.executorId,
				harness: "pi",
				provider: P07_EXECUTOR.provider,
				model: P07_EXECUTOR.requestedModel,
				isolationRuntime: "docker",
				imageRef: isolationEvidence.image.immutableRef,
				inferenceSplitMechanism: P07_INFERENCE_SPLIT_EVALUATION.selectedMechanism,
			},
			cumulativeLedgerPath: "ledgers/poda-v01-ledger.json",
			memoryLayout: {
				missionId: missionContract.missionId,
				armId: null,
				projectGeneralIsolatedFromExperimental: true,
				controllerOwnsWrites: true,
			},
			explicitLiveAuthorizationReference: null,
		},
		protectedAnchorLoad: anchorLoad,
		isolationEvidence,
		isolatedVerifierEvidence: verifierEvidence,
		memoryIsolationPassed: memoryIsolationEvaluation.passed,
		memoryIsolationReasons: memoryIsolationEvaluation.reasons,
	});
}
const readiness = inspectPodaV01Readiness({
	isolationEvidence,
	isolatedVerifierEvidence: verifierEvidence,
	missionContractValid: missionValidation.valid,
	sanitizedWorkspacePlanValid: planValidation.valid,
	memoryIsolationPassed: memoryIsolationEvaluation.passed,
});
writeJson("v01-transition-readiness.json", {
	schemaVersion: 1,
	generatedAt,
	liveDispatchAuthorized: false,
	autonomyActivated: false,
	currentPolicyState: {
		activePolicyVersion: P07_A_POLICY.policyVersion,
		liveExecutionAuthorized: P07_A_POLICY.liveExecutionAuthorized,
	},
	firstMissionCandidate: "poda-first-selfdev-readonly-observer",
	uiDecisions: PODA_V01_UI_DECISIONS,
	missionContractDraft: missionContract,
	missionContractValidation: missionValidation,
	sanitizedWorkspacePlan: PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN,
	sanitizedWorkspacePlanValidation: planValidation,
	pellizcoConstitutionBuild: {
		valid: pellizcoConstitutionBuild.valid,
		reasons: pellizcoConstitutionBuild.reasons,
	},
	dispatchPreparation: dispatchPrep,
	readiness,
	controllerState:
		"PodaController + cumulative ledger + Pi cockpit/executor seam + El Pellizco prepared; no mission approved/submitted/launched; P07-A LIVE inactive.",
});

// 7) Existing IDU-PI lab reuse assessment.
writeJson("lab-reuse-assessment.json", {
	schemaVersion: 1,
	generatedAt,
	reusedComponents: [
		{ file: "src/lab.ts", symbols: ["runDocker", "Docker", "LAB_LABEL", "removeLab", "sweepDeadLabs", "PROXY_SCRIPT", "EXEC_SCRIPT", "NO_EXIT_PROBE"], reuse: "label cleanup, docker CLI wrapper, internal-network+proxy allowlist pattern, offline code container exec pattern" },
		{ file: "src/lab-project.ts", symbols: ["readProject", "heldBack", "withoutSecrets", "encodeProject", "RECEIVE_SCRIPT"], reuse: "sanitized untrusted repo copy; keys/databases excluded; no hooks/filters run" },
		{ file: "src/lab-runner.ts", symbols: ["commandCodeKey"], reuse: "provider credential read in memory/stdin pattern; only own key" },
		{ file: "src/worker-memory.ts", symbols: ["ENGRAM_READ_ONLY_TOOLS", "ENGRAM_WRITE_TOOLS", "WORKER_ENGRAM_READONLY_DIRECTIVE", "extractMemoryCandidates"], reuse: "worker read-only Engram boundary + memory_candidates proposals" },
		{ file: "src/engram-readonly-shim.ts", symbols: ["rewriteEngramArgsForReadOnly"], reuse: "CLI/MCP read-only enforcement for workers" },
	],
	notReusedUnchanged: [
		"lab.ts runLab builds missing images and uses its own ephemeral agent/code containers; it was not treated as satisfying P07.4 effective isolation automatically.",
		"lab.ts LAB_IMAGE is not used by P07.4 probes; existing immutable local node:24 digest is used with --pull=never.",
		"lab.ts agent/code model uses OpenCode/CommandCode CLI and a custom `lab` shell wrapper; Pi existing read/edit/write/bash tools need the inference-broker split instead of that wrapper.",
	],
});

const summary = {
	schemaVersion: 1,
	generatedAt,
	offlineOnly: true,
	liveExecutionPerformed: false,
	autonomyActivated: false,
	realProviderCalls: 0,
	dockerIsolationPassed: isolationEvaluation.passed,
	dockerEffectiveIsolationObservationPassed: isolationObservationEvaluation.effective,
	isolatedVerifierPassed: verifierEvaluation.passed,
	pellizcoWithRealIsolationVerdict: pellizcoVerdict.status,
	fakeTransportOfflineDemoPassed:
		fakeTransport.wrongCapabilityTokenRejected &&
		fakeTransport.wrongModelRejected &&
		fakeTransport.sessionCacheContinuityObserved &&
		fakeTransport.cancellationAccounted &&
		!fakeTransport.brokerSecretAppearsInAnyWorkerResult,
	dockerTwoContainerFakeTransportPassed: dockerTransportEvaluation.passed,
	memoryPolicyIsolationPassed: memoryIsolationEvaluation.passed,
	protectedAnchorLoadedFromApprovedRevision: anchorLoad.loaded,
	missionContractDraftValid: missionValidation.valid,
	sanitizedWorkspacePlanValid: planValidation.valid,
	dispatchPreparationState: dispatchPrep?.state ?? "blocked",
	readinessState: readiness.state,
	artifactsDir,
	files: [
		"docker-isolation-evidence.json",
		"isolated-verifier-evidence.json",
		"inference-transport-evidence.json",
		"memory-policy-evidence.json",
		"protected-anchor-evidence.json",
		"v01-transition-readiness.json",
		"lab-reuse-assessment.json",
		"p07-4-summary.json",
	],
};
writeJson("p07-4-summary.json", summary);
console.log(JSON.stringify(summary, null, 2));
