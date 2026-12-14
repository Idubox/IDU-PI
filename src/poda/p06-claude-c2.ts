/**
 * P06-CLAUDE C2 identity/authentication helpers (offline, non-generative).
 *
 * Distinguishes requested model/effort, CLI-recognized model/effort and the
 * actually served model (result.modelUsage). It never invokes Claude for a
 * model response and never reads or extracts OAuth tokens.
 */
import { createHash } from "node:crypto";

export const P06_CLAUDE_C2_DOC_REFS = Object.freeze({
	modelConfig: "https://code.claude.com/docs/en/model-config",
	cliReference: "https://code.claude.com/docs/en/cli-reference",
	headless: "https://code.claude.com/docs/en/headless",
	legalAndCompliance: "https://code.claude.com/docs/en/legal-and-compliance",
});

export const P06_CLAUDE_V3_MODEL_PROPOSAL = Object.freeze({
	requestedModel: "claude-opus-5-5",
	displayName: "Claude Opus 5.5",
	effort: "high",
	effortIsSeparateParameter: true,
	requestedModelIdSource: "official model-config docs full model name / Anthropic API opus 5.5",
	opus55MinimumCliVersion: "2.1.280",
	effortErrorFixMinimumCliVersion: "2.1.314",
	observedInstalledCliVersion: "2.1.341",
	observedCliCompatibleWithOpus55: true,
	requestedVsRecognizedVsServed: Object.freeze({
		requested: "claude-opus-5-5 with --effort high",
		recognized: "documented supported model and effort flag for installed CLI >=2.1.280; runtime local acceptance is not independently evidenced without a live request",
		served: "must be read from result.modelUsage model keys/canonicalModel/provider during live preflight/turn; not yet observed",
	}),
	launchContract: Object.freeze({
		modelArg: "claude-opus-5-5",
		effortArg: "high",
		fallbackModelArgForbidden: "--fallback-model",
		perRunSettingsProposal: Object.freeze({
			model: "claude-opus-5-5",
			effortLevel: "high",
			switchModelsOnFlag: false,
			fallbackModel: Object.freeze([]),
		}),
		apiKeyFallbackForbidden: true,
		switchModelsOnFlagRequiredFalse: true,
		note: "Opus 5.5 has documented content-based automatic fallback for safety-flagged categories; switchModelsOnFlag=false makes non-interactive flagged requests refuse instead of switching.",
	}),
	authRequirements: Object.freeze({
		authStatusSource: "claude auth status (JSON, non-generative)",
		allowedOAuthMethods: Object.freeze(["claude.ai", "oauth_token"]),
		requiresLoggedIn: true,
		requiresFirstPartyApiProvider: true,
		requiresSubscriptionTypeAndPlanTier: true,
		requiresSanitizedAccountLabelPrefix: "claude-",
		requiresFutureLoginExpiresAt: true,
		requiresConfigDirectoryPresent: true,
		rejectsApiKeyMethods: Object.freeze(["api_key", "api_key_helper", "third_party", "none"]),
		noCredentialExtractionOrReuseOutsideOfficialCli: true,
	}),
	usageConditionsNotes: Object.freeze([
		"Consumer Terms apply to Pro/Max/Ultra subscription use; advertised limits assume ordinary individual use of Claude Code and Agent SDK.",
		"OAuth login is for the subscriber's ordinary use of Claude Code/native Anthropic apps; do not offer login to third parties, share tokens, or collect/store/intermediate Claude.ai credentials.",
		"Operator must confirm this single-operator local experiment remains ordinary individual use under the applicable Anthropic terms.",
	]),
});

function sha256Short(value: unknown): string | null {
	if (typeof value !== "string" || !value.trim()) return null;
	return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export interface SanitizedClaudeAuthStatus {
	observedAt: string;
	loggedIn: boolean;
	authMethod: string;
	apiProvider: string | null;
	subscriptionType: string | null;
	planTier: string | null;
	storedClaudeAiLogin: boolean;
	loginExpiresAt: string | null;
	accountLabel: string | null;
	emailHash: string | null;
	orgHash: string | null;
	configDirectoryPresent: boolean;
	configDirectoryHash: string | null;
	projectsDirectoryHash: string | null;
	analyticsDisabled: boolean | null;
	consoleProfileSignInOffered: boolean | null;
}

export function sanitizeClaudeAuthStatus(
	raw: unknown,
	observedAt: string,
): { ok: boolean; failures: string[]; record: SanitizedClaudeAuthStatus | null } {
	const failures: string[] = [];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, failures: ["auth_status_not_object"], record: null };
	}
	const rec = raw as Record<string, unknown>;
	if (typeof rec.loggedIn !== "boolean") failures.push("loggedInMissing");
	if (typeof rec.authMethod !== "string" || !rec.authMethod.trim()) failures.push("authMethodMissing");
	const emailHash = sha256Short(rec.email);
	const accountLabel = emailHash ? `claude-${emailHash}` : null;
	const record: SanitizedClaudeAuthStatus = {
		observedAt,
		loggedIn: rec.loggedIn === true,
		authMethod: typeof rec.authMethod === "string" ? rec.authMethod : "missing",
		apiProvider: typeof rec.apiProvider === "string" ? rec.apiProvider : null,
		subscriptionType: typeof rec.subscriptionType === "string" ? rec.subscriptionType : null,
		planTier: typeof rec.planTier === "string" ? rec.planTier : null,
		storedClaudeAiLogin: rec.storedClaudeAiLogin === true,
		loginExpiresAt: typeof rec.loginExpiresAt === "string" ? rec.loginExpiresAt : null,
		accountLabel,
		emailHash,
		orgHash: sha256Short(rec.orgId),
		configDirectoryPresent: typeof rec.configDirectory === "string" && rec.configDirectory.length > 0,
		configDirectoryHash: sha256Short(rec.configDirectory),
		projectsDirectoryHash: sha256Short(rec.projectsDirectory),
		analyticsDisabled: typeof rec.analyticsDisabled === "boolean" ? rec.analyticsDisabled : null,
		consoleProfileSignInOffered:
			typeof rec.consoleProfileSignInOffered === "boolean" ? rec.consoleProfileSignInOffered : null,
	};
	if (!accountLabel) failures.push("sanitizedAccountLabelMissing");
	return { ok: failures.length === 0, failures, record };
}

export function evaluateClaudeAuthAttestation(
	record: SanitizedClaudeAuthStatus,
	options: { nowMs?: number } = {},
): { passed: boolean; checks: Record<string, boolean>; failures: string[] } {
	const nowMs = options.nowMs ?? Date.now();
	const loginExpiryMs = record.loginExpiresAt ? Date.parse(record.loginExpiresAt) : Number.NaN;
	const checks: Record<string, boolean> = {
		logged_in: record.loggedIn === true,
		oauth_subscription_method: ["claude.ai", "oauth_token"].includes(record.authMethod),
		not_api_key_method: !["api_key", "api_key_helper", "third_party", "none"].includes(record.authMethod),
		first_party_provider: record.apiProvider === "firstParty",
		subscription_present: typeof record.subscriptionType === "string" && record.subscriptionType.trim().length > 0,
		plan_tier_present: typeof record.planTier === "string" && record.planTier.trim().length > 0,
		sanitized_account_label: typeof record.accountLabel === "string" && record.accountLabel.startsWith("claude-"),
		config_directory_present: record.configDirectoryPresent === true,
		login_expiry_future:
			typeof record.loginExpiresAt === "string" &&
			Number.isFinite(loginExpiryMs) &&
			loginExpiryMs > nowMs,
		stored_claude_login_when_claude_ai:
			record.authMethod !== "claude.ai" || record.storedClaudeAiLogin === true,
	};
	const failures = Object.entries(checks)
		.filter(([, ok]) => !ok)
		.map(([k]) => k);
	return { passed: failures.length === 0, checks, failures };
}

export interface SanitizedClaudeSettingsSummary {
	exists: boolean;
	model: string | null;
	effortLevel: string | null;
	fallbackModelConfigured: boolean;
	hasApiKeyHelper: boolean;
	hasAnthropicApiKeyEnv: boolean;
	switchModelsOnFlag: boolean | null;
	statusLineConfigured: boolean;
	statusLineType: string | null;
	hasSandboxSettings: boolean;
	hooksConfigured: boolean;
	permissionKeys: string[];
}

export function sanitizeClaudeSettingsSummary(raw: unknown): SanitizedClaudeSettingsSummary {
	const empty: SanitizedClaudeSettingsSummary = {
		exists: false,
		model: null,
		effortLevel: null,
		fallbackModelConfigured: false,
		hasApiKeyHelper: false,
		hasAnthropicApiKeyEnv: false,
		switchModelsOnFlag: null,
		statusLineConfigured: false,
		statusLineType: null,
		hasSandboxSettings: false,
		hooksConfigured: false,
		permissionKeys: [],
	};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
	const rec = raw as Record<string, unknown>;
	const env = rec.env && typeof rec.env === "object" && !Array.isArray(rec.env) ? (rec.env as Record<string, unknown>) : {};
	const statusLine = rec.statusLine && typeof rec.statusLine === "object" ? (rec.statusLine as Record<string, unknown>) : null;
	const permissions = rec.permissions && typeof rec.permissions === "object" ? (rec.permissions as Record<string, unknown>) : null;
	const fallback = rec.fallbackModel;
	return {
		exists: true,
		model: typeof rec.model === "string" ? rec.model : null,
		effortLevel: typeof rec.effortLevel === "string" ? rec.effortLevel : null,
		fallbackModelConfigured:
			(Array.isArray(fallback) && fallback.length > 0) || (typeof fallback === "string" && fallback.trim().length > 0),
		hasApiKeyHelper: Object.prototype.hasOwnProperty.call(rec, "apiKeyHelper"),
		hasAnthropicApiKeyEnv: Object.keys(env).some((k) => /ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN/i.test(k)),
		switchModelsOnFlag: typeof rec.switchModelsOnFlag === "boolean" ? rec.switchModelsOnFlag : null,
		statusLineConfigured: Boolean(statusLine),
		statusLineType: typeof statusLine?.type === "string" ? statusLine.type : null,
		hasSandboxSettings: Boolean(rec.sandbox),
		hooksConfigured: Boolean(rec.hooks),
		permissionKeys: permissions ? Object.keys(permissions).sort() : [],
	};
}

export function evaluateClaudeModelLaunchContract(params: {
	args: readonly string[];
	expectedModel: string;
	expectedEffort: string;
}): { passed: boolean; checks: Record<string, boolean>; failures: string[] } {
	const args = [...params.args];
	const flagValue = (flag: string) => {
		const i = args.indexOf(flag);
		return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
	};
	const checks: Record<string, boolean> = {
		model_arg_exact: flagValue("--model") === params.expectedModel,
		effort_arg_exact: flagValue("--effort") === params.expectedEffort,
		no_fallback_model_flag: !args.includes("--fallback-model"),
		no_dangerously_skip_permissions: !args.includes("--dangerously-skip-permissions"),
		stream_json_output:
			args.includes("--output-format") && flagValue("--output-format") === "stream-json",
		session_id_or_resume_present:
			(args.includes("--session-id") && flagValue("--session-id") !== null) ||
			(args.includes("--resume") && flagValue("--resume") !== null),
	};
	const failures = Object.entries(checks)
		.filter(([, ok]) => !ok)
		.map(([k]) => k);
	return { passed: failures.length === 0, checks, failures };
}

export interface ClaudeServedModelObservation {
	resultSubtype: string | null;
	resultIsError: boolean | null;
	resultStopReason: string | null;
	resultModelUsage: Array<{
		modelKey: string;
		canonicalModel: string | null;
		provider: string | null;
		inputTokens: number;
		outputTokens: number;
		thinkingTokens: number | null;
		cacheReadInputTokens: number;
		cacheCreationInputTokens: number;
		costUSD?: number | null;
		costBasis?: string | null;
	}>;
	servedModelIds: string[];
	servedProviders: string[];
}

export function evaluateClaudeServedModelUsage(
	observed: ClaudeServedModelObservation,
	expected: { model: string; provider?: string },
): { passed: boolean; checks: Record<string, boolean>; failures: string[]; notes: string[] } {
	const expectedProvider = expected.provider ?? "firstParty";
	const entries = observed.resultModelUsage;
	const modelMatches = entries.length > 0 && entries.every((e) => e.canonicalModel === expected.model || e.modelKey === expected.model);
	const providerMatches = entries.length > 0 && entries.every((e) => e.provider === expectedProvider);
	const checks: Record<string, boolean> = {
		model_usage_present: entries.length > 0,
		served_model_exact: modelMatches,
		served_provider_first_party: providerMatches,
		no_unexpected_served_models:
			observed.servedModelIds.length > 0 &&
			observed.servedModelIds.every((id) => id === expected.model) &&
			entries.every((e) => e.modelKey === expected.model || e.canonicalModel === expected.model),
		result_not_error: observed.resultIsError === false,
		result_not_refusal: observed.resultStopReason !== "refusal",
		result_success_subtype: observed.resultSubtype === null || observed.resultSubtype === "success",
	};
	const failures = Object.entries(checks)
		.filter(([, ok]) => !ok)
		.map(([k]) => k);
	const hasThinking = entries.some((e) => typeof e.thinkingTokens === "number" && e.thinkingTokens > 0);
	return {
		passed: failures.length === 0,
		checks,
		failures,
		notes: [
			"Served model identity must come from result.modelUsage (model key/canonicalModel/provider), not only the requested --model flag.",
			hasThinking
				? "thinkingTokens is present and Claude docs state it is already included in outputTokens; it is not added again to token totals."
				: "thinkingTokens absent in modelUsage; no separate reasoning claim is inferred.",
			"Client costUSD/costBasis are estimates, not provider billing; additional spend remains zero-policy constrained.",
		],
	};
}
