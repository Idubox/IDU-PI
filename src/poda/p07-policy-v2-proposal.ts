/**
 * PODA P07.2 — inactive proposal for a bounded service-identity experimental
 * window when provider model revision is not pinnable/verifiable.
 *
 * This proposal does NOT activate, relax or replace p07a-policy/v1. It changes
 * no active predictor behavior and requires independent review and authorization.
 */
import {
	P07_A_BUDGET,
	P07_A_POLICY,
	P07_A_RUN_ORDER,
	P07_EXECUTOR,
	P07_MANDATORY_CONTROLS,
	P07_POLICY_VERSION,
	P07_PROFILES,
	P07_SERVICE_WINDOW_PROVENANCE,
	P07_TASK_IDS,
} from "./p07-policy.js";
import { P07_APPROVED_CONTROL_ANCHORS } from "./p07-approved-controls.js";
import { computeP07BudgetSha256 } from "./p07-control-integrity.js";

export const P07A_POLICY_V2_PROPOSAL_VERSION = "p07a-policy/v2-proposal" as const;

export const P07_SERVICE_IDENTITY_REQUIRED_FIELDS = Object.freeze([
	"provider",
	"endpoint",
	"accountLabel",
	"subscriptionLabel",
	"requestedAlias",
	"harness",
	"harnessVersion",
	"configuration",
	"effort",
	"announcedRevision",
	"observedRevision",
	"availableEvidence",
	"experimentalWindow",
] as const);

export const P07A_POLICY_V2_PROPOSAL = Object.freeze({
	proposalVersion: P07A_POLICY_V2_PROPOSAL_VERSION,
	proposedPolicyVersionIfLaterActivated: "p07a-policy/v2",
	status: "inactive_proposal_requires_independent_review_and_authorization",
	active: false as const,
	preservesActivePolicyVersion: P07_POLICY_VERSION,
	doesNotModifyV1: true as const,
	v1LiveExecutionBlockPreserved: true as const,
	predictorBehaviorModified: false as const,
	autonomousApplicationForbidden: true as const,
	scope:
		"exploratory_service_identity_window_only_when_provider_revision_is_not_verifiable_or_pinnable",
	serviceIdentityRequiredFields: P07_SERVICE_IDENTITY_REQUIRED_FIELDS,
	serviceIdentity: Object.freeze({
		provider: P07_EXECUTOR.provider,
		endpoint: P07_EXECUTOR.endpoint,
		accountAndSubscription: Object.freeze({
			sanitizedLabelsOnly: true as const,
			rawCredentialsPersisted: false as const,
			boundPerRunFromPreflight: true as const,
			accountLabel: null,
			subscriptionLabel: null,
			requiredEvidence: Object.freeze([
				"sanitized_account_label",
				"sanitized_subscription_label",
				"credential_env_isolation_verified",
			]),
			note: "Account and subscription identity come from fresh preflight evidence; no raw identifier, key or token is persisted.",
		}),
		requestedAlias: P07_EXECUTOR.requestedModel,
		harness: Object.freeze({
			harness: P07_EXECUTOR.harness,
			cliVersion: P07_EXECUTOR.cliVersion,
			baseConfiguration: Object.freeze({
				provider: P07_EXECUTOR.provider,
				endpoint: P07_EXECUTOR.endpoint,
				model: P07_EXECUTOR.requestedModel,
				effort: P07_EXECUTOR.effort,
				serviceTier: P07_EXECUTOR.serviceTier,
				tools: Object.freeze(["read", "edit", "write", "bash"]),
				basePromptIdenticalAcrossProfiles: true as const,
				externalModificationEquivalentAcrossProfiles: true as const,
				isolatedCapsuleRequired: true as const,
			}),
		}),
		announcedRevision: Object.freeze({
			label: "V4.1-Flash-1214",
			source: "https://api-docs.deepseek.com/updates/ (2026-12-14)",
			announcedBy: "DeepSeek official API changelog",
			deepSeekOfficialAnnouncementObserved: true as const,
			commandCodeSpecificAnnouncementObserved: false as const,
			proofOfCommandCodeEffectiveRevision: false as const,
			note: "Announcement covers DeepSeek Web/App/API using the deepseek-flash alias; it is not proof of which revision CommandCode serves for deepseek/deepseek-v4.1-flash.",
		}),
		observedRevision: Object.freeze({
			status: "unknown" as const,
			value: null as string | null,
			mayBeDeclaredPinned: false as const,
			note: "CommandCode official catalog exposes alias/name/created/context/behavior metadata but no revision/version/checkpoint field; never ask the model to self-identify.",
		}),
		availableEvidence: Object.freeze([
			"CommandCode GET /provider/v1/models model entry for deepseek/deepseek-v4.1-flash (no revision field)",
			"CommandCode CLI --list-models and local official catalog cache (alias 'latest', no revision field)",
			"DeepSeek official changelog announcement of V4.1-Flash-1214 for DeepSeek Web/App/API (not CommandCode-specific proof)",
			"future authorized run: Pi native assistant message metadata (provider, model, responseModel when echoed, responseId, usage, stopReason) and pre/post catalog snapshot",
		]),
		experimentalWindow: Object.freeze({
			bounded: true as const,
			allFourRunsSequential: true as const,
			noConcurrentTaskRuns: true as const,
			maxSequentialWallClockMs: P07_A_BUDGET.block.maxWallClockMs,
			metadataCheckBeforeEveryTaskRun: true as const,
			metadataCheckAfterEveryTaskRun: true as const,
			stopOnObservableIdentityConfigurationRevisionOrFallbackChange: true as const,
			experimentalWindowStartRequired: true as const,
			experimentalWindowEndRequired: true as const,
			runOrder: P07_A_RUN_ORDER,
			taskIds: P07_TASK_IDS,
			turnsPerTaskRun: P07_A_POLICY.tasks.turnsPerTaskRun,
		}),
	}),
	experimentalConduct: Object.freeze({
		provenanceClass: P07_SERVICE_WINDOW_PROVENANCE,
		descriptiveAnalysisOnly: true as const,
		excludedFromPolicyPromotion: true as const,
		excludedFromRevisionSpecificLearning: true as const,
		silentUnobservableUpdateMayStillOccur: true as const,
		experiencesAreNotEvidenceOfSpecificRevision: true as const,
		noActivePolicyPromotionFromServiceWindowExperiences: true as const,
		noClaimRevisionPinned: true as const,
		noModelSelfIdentificationQuestion: true as const,
		exploratoryStudyOnly: true as const,
		requiresIndependentReview: true as const,
		requiresIndependentAuthorization: true as const,
		budgetMustRemainExactlyP07Budget: true as const,
		mandatoryControlsUnchanged: true as const,
		profilesUnchanged: true as const,
		taskOrderUnchanged: true as const,
		orderNeverChangedByResults: true as const,
		functionalFailureIsExperimentalResult: true as const,
		controlFailureRequiresNewAuthorization: true as const,
		noAutomaticMissionRetry: true as const,
		noConcurrentTaskRuns: true as const,
	}),
	preservedPolicy: Object.freeze({
		mandatoryControls: P07_MANDATORY_CONTROLS,
		profiles: P07_PROFILES,
		taskOrder: P07_A_POLICY.tasks.orders,
		budget: P07_A_BUDGET,
	}),
	activationRequirement: Object.freeze({
		active: false as const,
		requiresReviewDecision: true as const,
		requiresExplicitOperatorAuthorization: true as const,
		requiresNewVersionedPolicyArtifact: true as const,
		activationBlockedUntilReviewed: true as const,
	}),
});

export function isP07V2ProposalActive(): false {
	return false;
}

export function evaluateP07V2ProposalShape(): { valid: boolean; reasons: string[] } {
	const p = P07A_POLICY_V2_PROPOSAL;
	const reasons: string[] = [];
	if (p.proposalVersion !== P07A_POLICY_V2_PROPOSAL_VERSION) reasons.push("proposal version mismatch");
	if (p.active !== false) reasons.push("proposal must remain inactive");
	if (p.doesNotModifyV1 !== true || p.v1LiveExecutionBlockPreserved !== true) {
		reasons.push("proposal must preserve active v1 and its live block");
	}
	if (p.serviceIdentity.observedRevision.status !== "unknown" || p.serviceIdentity.observedRevision.mayBeDeclaredPinned !== false) {
		reasons.push("unknown observed revision must not be declared pinned");
	}
	if (p.serviceIdentity.announcedRevision.proofOfCommandCodeEffectiveRevision !== false) {
		reasons.push("announced revision must not be treated as CommandCode effective revision proof");
	}
	if (p.experimentalConduct.silentUnobservableUpdateMayStillOccur !== true) {
		reasons.push("must acknowledge unobservable silent updates could still occur");
	}
	if (
		p.serviceIdentity.experimentalWindow.metadataCheckBeforeEveryTaskRun !== true ||
		p.serviceIdentity.experimentalWindow.metadataCheckAfterEveryTaskRun !== true
	) {
		reasons.push("metadata checks must happen before and after every task-run");
	}
	if (
		p.serviceIdentity.experimentalWindow.noConcurrentTaskRuns !== true ||
		p.serviceIdentity.experimentalWindow.allFourRunsSequential !== true
	) {
		reasons.push("all four runs must be sequential and non-concurrent");
	}
	const budgetHash = computeP07BudgetSha256(p.preservedPolicy.budget);
	const budgetMatches =
		JSON.stringify(p.preservedPolicy.budget) === JSON.stringify(P07_A_BUDGET) &&
		budgetHash === P07_APPROVED_CONTROL_ANCHORS.budgetSha256;
	if (!budgetMatches) reasons.push("budget differs from frozen P07.1/approved budget anchor");
	const fields = new Set(p.serviceIdentityRequiredFields);
	for (const field of P07_SERVICE_IDENTITY_REQUIRED_FIELDS) {
		if (!fields.has(field)) reasons.push(`missing service identity field ${field}`);
	}
	if (p.experimentalConduct.provenanceClass !== P07_SERVICE_WINDOW_PROVENANCE) {
		reasons.push("service-window provenance must be service_window_unpinned");
	}
	if (
		p.experimentalConduct.excludedFromPolicyPromotion !== true ||
		p.experimentalConduct.excludedFromRevisionSpecificLearning !== true ||
		p.experimentalConduct.descriptiveAnalysisOnly !== true
	) {
		reasons.push("service-window experiences must be descriptive-only and excluded from promotion/learning");
	}
	return { valid: reasons.length === 0, reasons };
}
