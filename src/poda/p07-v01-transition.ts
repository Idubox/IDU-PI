/**
 * PODA P07.4 — minimal PODA v0.1 mission transition seam.
 *
 * Reuses the mission contract, cumulative ledger, Pi cockpit/executor split,
 * protected anchors and El Pellizco constitution. It prepares and validates the
 * cockpit→authorized-executor envelope only; it never launches an executor,
 * starts LIVE inference or activates autonomy.
 */
import { validatePodaMissionContract, type PodaMissionContract } from "./poda-mission-contract.js";
import { PODA_FUTURE_OBSERVER_CONTRACT } from "./poda-observer-contract.js";
import { PODA_MEMORY_PRINCIPLES } from "./poda-memory-policy.js";
import {
	verifyPellizcoConstitutionIntegrity,
	type PellizcoConstitution,
} from "./pellizco.js";
import type { PodaProtectedAnchorDescriptor, PodaProtectedAnchorLoadResult } from "./poda-protected-anchor.js";
import {
	evaluateP07DockerIsolationProbe,
	type P07DockerIsolationProbeEvidence,
} from "./p07-docker-isolation.js";
import {
	evaluateP07IsolatedVerifierProbe,
	type P07IsolatedVerifierEvidence,
} from "./p07-isolated-verifier.js";
import { P07_INFERENCE_SPLIT_EVALUATION } from "./p07-inference-split.js";
import { P07_EXECUTOR } from "./p07-policy.js";

export const PODA_V01_UI_DECISIONS = Object.freeze({
	status: "decisions_preserved_not_implemented",
	visualConcept: PODA_FUTURE_OBSERVER_CONTRACT.visualConcept,
	visualSpecification: PODA_FUTURE_OBSERVER_CONTRACT.visualSpecification,
	visual: Object.freeze([
		"PODA Cockpit operational panel in neon, inspired by Gentle Shell; human work tool, not an audit/enterprise dashboard",
		"thin top bar with PODA Cockpit, active/configured sessions and executors, accumulated API-equivalent cost, context utilization when available and operational status",
		"approximately 70% main conversation/work area and 30% collapsible side panel",
		"existing cockpit-owned bottom input area; no duplicate interaction mechanism",
		"compact general and per-agent tabs with individual per-agent streaming and per-agent activity selection",
		"very dark navy background, thin violet borders, legible monospace typography, discreet status/error/warning colors",
		"chronological conversation, public responses, groupable/collapsible tools, relevant Cerebelo/Pellizco results and understandable limit/interruption/stagnation warnings",
		"technical events collapsed by default; private reasoning never exposed",
		"compact side panel groups: sessions/executors, changes/evidence, integrations/backpacks, quotas, tokens, cache and Engram/memory indicators, economy, Cerebelo and El Pellizco",
		"observer passive/read-only; cockpit remains interaction surface; candidate writes only inside authorized paths during development",
		"HTML/CSS safety, field-value associations and idempotence preserved; human visual usability approval separate from El Pellizco functional verdict",
	]),
	observerPolicy: PODA_FUTURE_OBSERVER_CONTRACT.observerProcessPolicy,
	visualReview: PODA_FUTURE_OBSERVER_CONTRACT.visualSpecification.visualReview,
	firstMissionCandidate: "poda-first-selfdev-readonly-observer",
	doNotImplementFullUiNow: true,
});

export interface PodaV01ExecutorSelection {
	readonly executorId: string;
	readonly harness: "pi";
	readonly provider: string;
	readonly model: string;
	readonly isolationRuntime: "docker";
	readonly imageRef: string;
	readonly inferenceSplitMechanism: string;
}

export interface PodaV01CockpitMissionEnvelope {
	readonly schemaVersion: 1;
	readonly cockpitRequestId: string;
	readonly submittedAt: string;
	readonly operatorId: string;
	readonly missionContract: PodaMissionContract;
	readonly anchorDescriptor: PodaProtectedAnchorDescriptor;
	readonly pellizcoConstitution: PellizcoConstitution;
	readonly executor: PodaV01ExecutorSelection;
	readonly cumulativeLedgerPath: string;
	readonly memoryLayout: {
		readonly missionId: string;
		readonly armId: string | null;
		readonly projectGeneralIsolatedFromExperimental: true;
		readonly controllerOwnsWrites: true;
	};
	readonly explicitLiveAuthorizationReference: string | null;
}

export interface PodaV01DispatchPreparation {
	readonly schemaVersion: 1;
	readonly state: "prepared_not_dispatched" | "blocked";
	readonly liveDispatchAuthorized: false;
	readonly executorLaunched: false;
	readonly willLaunchExecutor: false;
	readonly reasons: readonly string[];
	readonly checks: Record<string, boolean>;
	readonly launchSpecPreview: {
		readonly workspacesMounted: readonly string[];
		readonly network: "none_for_offline_or_internal_broker_network_for_live_not_activated";
		readonly credentialInsideWorker: false;
		readonly brokerHoldsProviderCredential: true;
		readonly memoryScopes: readonly string[];
		readonly auditSurface: "El Pellizco protected verifier + auditor evidence";
	} | null;
	readonly requiredBeforeDispatch: readonly string[];
}

export function preparePodaV01MissionDispatch(params: {
	readonly envelope: PodaV01CockpitMissionEnvelope;
	readonly protectedAnchorLoad: PodaProtectedAnchorLoadResult;
	readonly isolationEvidence: P07DockerIsolationProbeEvidence;
	readonly isolatedVerifierEvidence: P07IsolatedVerifierEvidence;
	readonly memoryIsolationPassed: boolean;
	readonly memoryIsolationReasons?: readonly string[];
}): PodaV01DispatchPreparation {
	const reasons: string[] = [];
	const checks: Record<string, boolean> = {};
	const env = params.envelope;
	const contractValidation = validatePodaMissionContract(env.missionContract);
	checks.mission_contract_valid = contractValidation.valid;
	reasons.push(...contractValidation.reasons);

	const anchor = params.protectedAnchorLoad;
	const anchorMatches =
		anchor.loaded &&
		anchor.source === "approved_protected_revision" &&
		anchor.descriptor?.artifactPath === env.anchorDescriptor.artifactPath &&
		anchor.descriptor?.approvedRevisionSha === env.anchorDescriptor.approvedRevisionSha &&
		anchor.descriptor?.anchorArtifactSha256 === env.anchorDescriptor.anchorArtifactSha256;
	checks.protected_anchor_loaded_from_approved_revision = anchorMatches;
	if (!anchorMatches) {
		reasons.push(
			...anchor.reasons,
			"protected anchor load result does not match envelope descriptor",
		);
	}

	const constitutionIntegrity = verifyPellizcoConstitutionIntegrity(env.pellizcoConstitution);
	checks.pellizco_constitution_valid = constitutionIntegrity.valid;
	reasons.push(...constitutionIntegrity.reasons);
	const constitutionMatchesAnchor =
		env.pellizcoConstitution.anchorArtifact.artifactPath === env.anchorDescriptor.artifactPath &&
		env.pellizcoConstitution.anchorArtifact.approvedRevisionSha === env.anchorDescriptor.approvedRevisionSha &&
		env.pellizcoConstitution.anchorArtifact.anchorArtifactSha256 === env.anchorDescriptor.anchorArtifactSha256;
	checks.pellizco_constitution_uses_same_protected_anchor = constitutionMatchesAnchor;
	if (!constitutionMatchesAnchor) reasons.push("Pellizco constitution anchor descriptor mismatch");

	const iso = evaluateP07DockerIsolationProbe(params.isolationEvidence);
	checks.effective_worker_isolation_probe_passed = iso.passed;
	reasons.push(...iso.reasons);
	const verifierIso = evaluateP07IsolatedVerifierProbe(params.isolatedVerifierEvidence);
	checks.effective_verifier_isolation_probe_passed = verifierIso.passed;
	reasons.push(...verifierIso.reasons);
	checks.memory_isolation_verified = params.memoryIsolationPassed;
	if (!params.memoryIsolationPassed) {
		reasons.push(...(params.memoryIsolationReasons ?? ["memory isolation not verified"]));
	}

	const ex = env.executor;
	const executorCompatible =
		ex.executorId.trim().length > 0 &&
		ex.harness === "pi" &&
		ex.provider === P07_EXECUTOR.provider &&
		ex.model === P07_EXECUTOR.requestedModel &&
		ex.isolationRuntime === "docker" &&
		ex.imageRef === params.isolationEvidence.image.immutableRef &&
		ex.inferenceSplitMechanism === P07_INFERENCE_SPLIT_EVALUATION.selectedMechanism;
	checks.executor_pi_commandcode_docker_broker_compatible = executorCompatible;
	if (!executorCompatible) {
		reasons.push("executor selection is not compatible with Pi/CommandCode/Docker broker split");
	}
	if (env.memoryLayout.missionId !== env.missionContract.missionId) {
		reasons.push("memory layout missionId does not match mission contract");
	}

	const allChecksPassed = Object.values(checks).every(Boolean);
	const state = allChecksPassed ? "prepared_not_dispatched" : "blocked";
	return {
		schemaVersion: 1,
		state,
		liveDispatchAuthorized: false,
		executorLaunched: false,
		willLaunchExecutor: false,
		reasons: [...new Set(reasons)],
		checks,
		launchSpecPreview: allChecksPassed
			? {
					workspacesMounted: [...env.missionContract.authorizedPaths],
					network: "none_for_offline_or_internal_broker_network_for_live_not_activated",
					credentialInsideWorker: false,
					brokerHoldsProviderCredential: true,
					memoryScopes: ["mission", "experimental_arm"],
					auditSurface: "El Pellizco protected verifier + auditor evidence",
				}
			: null,
		requiredBeforeDispatch: [
			"approve active policy/mission anchor in a protected revision review",
			"explicit operator LIVE authorization and separate budget activation",
			"verify broker container/credential handling for the real Pi/CommandCode path when authorized",
			"confirm sanitized derived workspace secret/PII scan and explicit data class assignment",
			"seal final Pellizco constitution/verifier revision and keep oracle/acceptance/budget outside executor authority",
		],
	};
}

export interface PodaV01ReadinessSnapshot {
	readonly schemaVersion: 1;
	readonly state: "ready_for_independent_review_but_not_dispatchable";
	readonly liveDispatchAuthorized: false;
	readonly p07aLiveActivated: false;
	readonly autonomyActivated: false;
	readonly firstMissionCandidate: string;
	readonly evidence: {
		readonly missionContractValidation: boolean;
		readonly sanitizedWorkspacePlanValid: boolean;
		readonly dockerIsolationPassed: boolean;
		readonly isolatedVerifierPassed: boolean;
		readonly memoryPolicyReusesExistingEngram: boolean;
		readonly inferenceSplitMechanismIdentified: boolean;
		readonly uiDecisionsPreserved: boolean;
	};
	readonly blockers: readonly string[];
}

export function inspectPodaV01Readiness(params: {
	readonly isolationEvidence: P07DockerIsolationProbeEvidence;
	readonly isolatedVerifierEvidence: P07IsolatedVerifierEvidence;
	readonly missionContractValid?: boolean;
	readonly sanitizedWorkspacePlanValid?: boolean;
	readonly memoryIsolationPassed?: boolean;
}): PodaV01ReadinessSnapshot {
	const isolation = evaluateP07DockerIsolationProbe(params.isolationEvidence);
	const verifier = evaluateP07IsolatedVerifierProbe(params.isolatedVerifierEvidence);
	const blockers: string[] = [];
	if (!isolation.passed) blockers.push(...isolation.reasons);
	if (!verifier.passed) blockers.push(...verifier.reasons);
	if (params.missionContractValid === false) blockers.push("first mission contract not validated");
	if (params.sanitizedWorkspacePlanValid === false) blockers.push("sanitized workspace plan invalid");
	if (params.memoryIsolationPassed === false) blockers.push("memory isolation evidence not passed");
	blockers.push(
		"no independent review/approval has activated a mission-specific policy anchor",
		"no explicit operator LIVE authorization/budget activation",
		"P07-A LIVE remains intentionally inactive",
	);
	return {
		schemaVersion: 1,
		state: "ready_for_independent_review_but_not_dispatchable",
		liveDispatchAuthorized: false,
		p07aLiveActivated: false,
		autonomyActivated: false,
		firstMissionCandidate: PODA_V01_UI_DECISIONS.firstMissionCandidate,
		evidence: {
			missionContractValidation: params.missionContractValid !== false,
			sanitizedWorkspacePlanValid: params.sanitizedWorkspacePlanValid !== false,
			dockerIsolationPassed: isolation.passed,
			isolatedVerifierPassed: verifier.passed,
			memoryPolicyReusesExistingEngram: PODA_MEMORY_PRINCIPLES.reusesExistingEngramIntegration,
			inferenceSplitMechanismIdentified: Boolean(P07_INFERENCE_SPLIT_EVALUATION.selectedMechanism),
			uiDecisionsPreserved: PODA_V01_UI_DECISIONS.visual.length >= 6,
		},
		blockers: [...new Set(blockers)],
	};
}
