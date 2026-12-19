/**
 * Versioned P06-CLAUDE policy v3 PROPOSAL for review.
 *
 * This is NOT active and deliberately does not mutate p06-claude-policy/v2.
 * It records the bounded C2/C4/C5 findings and conditions that would need
 * separate operator review/authorization before activating any v3 experiment.
 */
import { P06_CLAUDE_BUDGET, P06_CLAUDE_POLICY, P06_CLAUDE_POLICY_VERSION } from "./p06-claude-prep.js";
import { P06_CLAUDE_C2_DOC_REFS, P06_CLAUDE_V3_MODEL_PROPOSAL } from "./p06-claude-c2.js";
import {
	P06_CLAUDE_C4_STATUSLINE_DOC_REF,
	P06_CLAUDE_C4_USAGE_PANEL_REF,
	P06_CLAUDE_STATUSLINE_CAPABILITY,
} from "./p06-claude-c4-statusline.js";
import {
	P06_CLAUDE_C5_SANDBOX_DOC_REFS,
	P06_CLAUDE_SANDBOX_REQUIREMENTS,
} from "./p06-claude-c5-sandbox.js";

export const P06_CLAUDE_V3_PROPOSAL_VERSION = "p06-claude-policy/v3-proposal" as const;

export const P06_CLAUDE_V3_PROPOSAL = Object.freeze({
	policyVersion: P06_CLAUDE_V3_PROPOSAL_VERSION,
	status: "proposal_pending_review_not_active",
	preservesActivePolicyVersion: P06_CLAUDE_POLICY_VERSION,
	requiresSeparateReviewBeforeActivation: true,
	requiresSeparateLiveAuthorization: true,
	budgetUnchangedFromV2: P06_CLAUDE_BUDGET,
	preservedV2PolicyAreas: Object.freeze([
		"shared fungible per-arm budget (C1 unchanged)",
		"same mission/tracks/N=1 limitation (C3 unchanged)",
		"provider separation and predictor shadow-only",
		"Claude additive cache semantics and no exact-inference claims from events",
	]),
	c2: Object.freeze({
		modelIdentity: P06_CLAUDE_V3_MODEL_PROPOSAL,
		docRefs: P06_CLAUDE_C2_DOC_REFS,
		requestedModelExplicitlyNotTheV2CombinedLabel: "v2 requestedModel 'claude-opus-5-5-high' is superseded in this proposal by 'claude-opus-5-5' + --effort high",
		authAttestationRequiredFields: Object.freeze([
			"loggedIn",
			"authMethod in claude.ai|oauth_token",
			"apiProvider=firstParty",
			"subscriptionType",
			"planTier",
			"sanitized account label claude-<hash>",
			"configDirectory present",
			"future loginExpiresAt",
		]),
		noApiKeyFallbackRequirements: Object.freeze([
			"authMethod not api_key/api_key_helper/third_party/none",
			"ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN absent from worker env",
			"global/local settings apiKeyHelper absent",
			"--fallback-model absent; fallbackModel chain empty",
			"switchModelsOnFlag=false in per-run settings so flagged requests refuse instead of automatic model switch",
		]),
		servedModelVerification:
			"Read result.modelUsage model keys/canonicalModel/provider during live preflight/turn and require exact requested model + firstParty; record requested vs recognized vs served separately.",
		tokenSemantics:
			"thinkingTokens in modelUsage is already included in outputTokens (official ModelUsage docs); do not add separately. Per-call assistant usage remains additive for cache tokens.",
		usageConditions: P06_CLAUDE_V3_MODEL_PROPOSAL.usageConditionsNotes,
	}),
	c4: Object.freeze({
		status: "blocked_even_in_proposal_no_verified_non_generative_preflight_source",
		statusLine: P06_CLAUDE_STATUSLINE_CAPABILITY,
		docRefs: Object.freeze({
			statusline: P06_CLAUDE_C4_STATUSLINE_DOC_REF,
			usagePanel: P06_CLAUDE_C4_USAGE_PANEL_REF,
		}),
		statusLineEvaluation:
			"Runs locally without API tokens, but rate_limits exists only after first API response, windows are optional/dropped after reset, updates are event-driven/debounced, print/stream-json support is not documented, and account/subscription are absent from payload. It is at most a reactive post-response observation, not a preventive preflight source.",
		operatorAssistedProtocolProposal: Object.freeze({
			status: "proposed_future_experiment_requires_separate_authorization_not_enabled",
			phases: Object.freeze([
				"preflight: operator reads official authenticated usage panel claude.ai/settings/usage and records fresh sanitized snapshot manually",
				"pre-turn 1: no provider-sourced quota reading exists before first response; preventive cap cannot be guaranteed from panel/statusLine alone",
				"during mission: optional sanitized statusLine post-response observations (if interactive-only behavior is explicitly tested); never treated as continuous/on-demand",
				"post-turn/mission: operator reads official panel again and reconciles sanitized observations and observed usage",
			]),
			limitations: Object.freeze([
				"manual snapshot is operator-attested, not machine-verified provider API; freshness/accuracy not guaranteed",
				"no statusLine/panel observation exists before first API response; first call cannot be bounded preventively by this source",
				"statusLine print/stream-json support not documented; interactive mode only is not verified without authorized live test",
				"no account/subscription binding in statusLine payload; would require out-of-band claude auth status + run config binding",
				"reactive observations cannot undo already-billed requests; US$0 additional spend cannot be guaranteed if subscription limits are exhausted mid-mission",
				"requires separate versioned authorization and cannot relax v2 automatically",
			]),
			requiresSeparateAuthorization: true,
			relaxesV2Automatically: false,
		}),
		currentV2PolicyRemainsUnchanged: true,
		liveC4Blocked: true,
	}),
	c5: Object.freeze({
		status: "blocked_no_ready_whole_process_sandbox_in_current_inventory",
		requirements: P06_CLAUDE_SANDBOX_REQUIREMENTS,
		docRefs: P06_CLAUDE_C5_SANDBOX_DOC_REFS,
		selectedMechanismNow: null,
		feasibleFutureOptionsRequiringAuthorization: Object.freeze([
			"install/configure @anthropic-ai/sandbox-runtime in a general-purpose WSL2 Linux distro with bubblewrap+socat, per-run settings, per-run config/tmp, deny oracle/foreign creds/other arm; beta research preview",
			"start/configure Docker Desktop or dedicated non-root container with mounted run workspace and minimal Claude config, default-deny network allowlist, deny oracle/foreign creds/other arm; requires explicit authorization and negative probes",
			"dedicated VM with separate OS boundary if stronger separation required; heavier than current bounded scope",
		]),
		notAccepted: Object.freeze([
			"bash sandbox only (does not cover built-in file tools, MCP servers, hooks, descendants; not a security boundary; unsupported native Windows)",
			"IDU-PI config capsule alone (config-level separation, not OS whole-process sandbox)",
		]),
		equivalentProfileRequiredForBothArms: true,
		liveC5Blocked: true,
	}),
});
