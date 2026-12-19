import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkerArgs } from "../src/cmdline.js";
import type { IduConfig, IduProfile } from "../src/types.js";
import {
	evaluateClaudeAuthAttestation,
	evaluateClaudeModelLaunchContract,
	evaluateClaudeServedModelUsage,
	sanitizeClaudeAuthStatus,
	sanitizeClaudeSettingsSummary,
} from "../src/poda/p06-claude-c2.js";
import { parseP06ClaudeCliStream } from "../src/poda/p06-instrumentation.js";
import {
	P06_CLAUDE_STATUSLINE_CAPABILITY,
	buildClaudeStatusLineIpcObservation,
	sanitizeClaudeStatusLinePayload,
} from "../src/poda/p06-claude-c4-statusline.js";
import {
	P06_CLAUDE_SANDBOX_REQUIREMENTS,
	evaluateP06ClaudeWholeProcessSandboxProfile,
	selectP06ClaudeMinimalSandboxMechanism,
	verifyP06ClaudeSandboxArmEquivalence,
	type P06ClaudeSandboxObservation,
	type P06ClaudeSandboxProfile,
} from "../src/poda/p06-claude-c5-sandbox.js";
import { P06_CLAUDE_V3_PROPOSAL, P06_CLAUDE_V3_PROPOSAL_VERSION } from "../src/poda/p06-claude-v3-proposal.js";
import { P06_CLAUDE_BUDGET, P06_CLAUDE_POLICY_VERSION } from "../src/poda/p06-claude-prep.js";

const NOW = "2026-12-14T19:00:00.000Z";

function sampleAuth(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		loggedIn: true,
		authMethod: "claude.ai",
		apiProvider: "firstParty",
		analyticsDisabled: false,
		projectsDirectory: "C:/Users/private-user/.claude/projects",
		configDirectory: "C:/Users/private-user/.claude",
		loginExpiresAt: "2026-12-26T00:14:29.825Z",
		consoleProfileSignInOffered: true,
		email: "private-person@example.invalid",
		orgId: "org-private-id",
		orgName: "Private Org Name",
		subscriptionType: "pro",
		storedClaudeAiLogin: true,
		planTier: "pro",
		storedLoginOrganizationUuid: "org-uuid-private",
		...overrides,
	};
}

test("P06-CLAUDE.2 C2: auth status sanitizer and evaluator reject API keys/expired logins without leaking raw identity", () => {
	const sanitize = sanitizeClaudeAuthStatus(sampleAuth(), NOW);
	assert.equal(sanitize.ok, true);
	assert.ok(sanitize.record);
	const serialized = JSON.stringify(sanitize.record);
	assert.equal(serialized.includes("private-person@example.invalid"), false);
	assert.equal(serialized.includes("C:/Users/private-user"), false);
	assert.equal(serialized.includes("org-private-id"), false);
	assert.equal(serialized.includes("Private Org Name"), false);
	assert.ok(sanitize.record.accountLabel?.startsWith("claude-"));
	const evalOk = evaluateClaudeAuthAttestation(sanitize.record!, { nowMs: Date.parse(NOW) });
	assert.equal(evalOk.passed, true, evalOk.failures.join("; "));
	assert.equal(evalOk.checks.oauth_subscription_method, true);
	assert.equal(evalOk.checks.not_api_key_method, true);

	for (const [overrides, expectedFailure] of [
		[{ authMethod: "api_key" }, "oauth_subscription_method"],
		[{ authMethod: "api_key_helper" }, "not_api_key_method"],
		[{ apiProvider: "bedrock" }, "first_party_provider"],
		[{ loggedIn: false }, "logged_in"],
		[{ loginExpiresAt: "2026-01-01T00:00:00.000Z" }, "login_expiry_future"],
		[{ storedClaudeAiLogin: false }, "stored_claude_login_when_claude_ai"],
	] as const) {
		const s = sanitizeClaudeAuthStatus(sampleAuth(overrides), NOW);
		assert.ok(s.record);
		const evaluated = evaluateClaudeAuthAttestation(s.record!, { nowMs: Date.parse(NOW) });
		assert.equal(evaluated.passed, false);
		assert.ok(evaluated.failures.includes(expectedFailure), JSON.stringify(evaluated.failures));
	}
	const noEmail = sanitizeClaudeAuthStatus(sampleAuth({ email: undefined }), NOW);
	assert.equal(noEmail.ok, false);
	assert.ok(noEmail.failures.includes("sanitizedAccountLabelMissing"));

	const settings = sanitizeClaudeSettingsSummary({
		model: "sonnet",
		statusLine: { type: "command", command: "private-script-path" },
		permissions: { allow: ["Read"], deny: [] },
		hooks: { PreToolUse: [] },
		env: { ANTHROPIC_API_KEY: "secret-value" },
	});
	assert.equal(settings.hasAnthropicApiKeyEnv, true);
	assert.equal(settings.hasApiKeyHelper, false);
	assert.equal(settings.statusLineConfigured, true);
	assert.equal(JSON.stringify(settings).includes("private-script-path"), false);
	assert.equal(JSON.stringify(settings).includes("secret-value"), false);
	const helperSettings = sanitizeClaudeSettingsSummary({ apiKeyHelper: "helper-script", fallbackModel: ["sonnet"] });
	assert.equal(helperSettings.hasApiKeyHelper, true);
	assert.equal(helperSettings.fallbackModelConfigured, true);
});

test("P06-CLAUDE.2 C2: v3 proposal corrects requested model to claude-opus-5-5 + effort high while v2 stays active", () => {
	assert.equal(P06_CLAUDE_POLICY_VERSION, "p06-claude-policy/v2");
	assert.equal(P06_CLAUDE_V3_PROPOSAL_VERSION, "p06-claude-policy/v3-proposal");
	assert.equal(P06_CLAUDE_V3_PROPOSAL.status, "proposal_pending_review_not_active");
	assert.equal(P06_CLAUDE_V3_PROPOSAL.requiresSeparateReviewBeforeActivation, true);
	assert.equal(P06_CLAUDE_V3_PROPOSAL.preservesActivePolicyVersion, "p06-claude-policy/v2");
	assert.deepEqual(P06_CLAUDE_V3_PROPOSAL.budgetUnchangedFromV2, P06_CLAUDE_BUDGET);
	assert.equal(P06_CLAUDE_V3_PROPOSAL.c2.modelIdentity.requestedModel, "claude-opus-5-5");
	assert.equal(P06_CLAUDE_V3_PROPOSAL.c2.modelIdentity.effort, "high");
	assert.equal(P06_CLAUDE_V3_PROPOSAL.c2.modelIdentity.launchContract.perRunSettingsProposal.switchModelsOnFlag, false);
	assert.equal(P06_CLAUDE_V3_PROPOSAL.c2.modelIdentity.observedCliCompatibleWithOpus55, true);
	assert.equal(P06_CLAUDE_V3_PROPOSAL.c4.liveC4Blocked, true);
	assert.equal(P06_CLAUDE_V3_PROPOSAL.c5.liveC5Blocked, true);

	const profile: IduProfile = {
		harness: "claude",
		provider: "anthropic",
		model: "claude-opus-5-5",
		effort: "high",
		permissions: "workspace",
	};
	const config: IduConfig = {
		version: "2.4.0",
		oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
		defaultTimeoutMs: 60_000,
		maxConcurrentWorkers: 1,
		clis: {},
	};
	const built = buildWorkerArgs(profile, "placeholder", [], config, {
		sessionId: "123e4567-e89b-42d3-a456-426614174000",
		isResumed: false,
		stock: true,
	});
	const contract = evaluateClaudeModelLaunchContract({ args: built.args, expectedModel: "claude-opus-5-5", expectedEffort: "high" });
	assert.equal(contract.passed, true, contract.failures.join("; "));
	assert.equal(built.args[built.args.indexOf("--model") + 1], "claude-opus-5-5");
	assert.equal(built.args[built.args.indexOf("--effort") + 1], "high");
	assert.equal(built.args.includes("--fallback-model"), false);
	assert.equal(built.args.includes("--dangerously-skip-permissions"), false);

	// Served model comes from result.modelUsage, never only from --model.
	const stdout = [
		JSON.stringify({ type: "system", subtype: "init", session_id: "sid" }),
		JSON.stringify({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 } } }),
		JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			stop_reason: null,
			usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 },
			modelUsage: {
				"claude-opus-5-5": {
					inputTokens: 10,
					outputTokens: 5,
					thinkingTokens: 2,
					cacheReadInputTokens: 20,
					cacheCreationInputTokens: 3,
					costUSD: 0.01,
					canonicalModel: "claude-opus-5-5",
					provider: "firstParty",
					costBasis: "list",
				},
			},
		}),
	].join("\n");
	const parsed = parseP06ClaudeCliStream(stdout);
	assert.equal(parsed.resultModelUsage.length, 1);
	assert.equal(parsed.resultModelUsage[0].thinkingTokens, 2);
	assert.deepEqual(parsed.servedModelIds, ["claude-opus-5-5"]);
	assert.deepEqual(parsed.servedProviders, ["firstParty"]);
	const servedOk = evaluateClaudeServedModelUsage(parsed, { model: "claude-opus-5-5", provider: "firstParty" });
	assert.equal(servedOk.passed, true, servedOk.failures.join("; "));
	assert.ok(servedOk.notes.some((n) => n.includes("already included in outputTokens")));
	const servedFallback = evaluateClaudeServedModelUsage(
		{ ...parsed, servedModelIds: ["claude-opus-5-5", "claude-opus-4-8"], resultModelUsage: [...parsed.resultModelUsage, { ...parsed.resultModelUsage[0], modelKey: "claude-opus-4-8", canonicalModel: "claude-opus-4-8" }] },
		{ model: "claude-opus-5-5", provider: "firstParty" },
	);
	assert.equal(servedFallback.passed, false);
	const servedRefusal = evaluateClaudeServedModelUsage({ ...parsed, resultStopReason: "refusal" }, { model: "claude-opus-5-5", provider: "firstParty" });
	assert.equal(servedRefusal.passed, false);
});

function statusLineSample(overrides: Record<string, any> = {}): Record<string, any> {
	const future = Math.floor(Date.parse(NOW) / 1000) + 3600;
	return {
		cwd: "C:/private/cwd/leak",
		session_id: "raw-session-id-should-hash",
		transcript_path: "C:/private/transcript.jsonl",
		model: { id: "claude-opus-5-5", display_name: "Opus" },
		version: "2.1.341",
		effort: { level: "high" },
		rate_limits: {
			five_hour: { used_percentage: 23.5, resets_at: future },
			seven_day: { used_percentage: 41.2, resets_at: future + 86400 },
		},
		prompt_cache: { warm: true, caching_observed: true, ttl: "1h", hit_ratio: 0.91, requests: 14, misses: 2, cache_write_tokens: 352000 },
		...overrides,
	};
}

test("P06-CLAUDE.2 C4: statusLine sanitizer is reactive-only, strips private fields and fails before first response", () => {
	const sanitized = sanitizeClaudeStatusLinePayload(statusLineSample(), { observedAt: NOW });
	assert.equal(sanitized.ok, true);
	assert.ok(sanitized.observation);
	assert.equal(sanitized.observation!.rateLimits?.fiveHour.remainingPercentage, 76.5);
	assert.equal(sanitized.observation!.rateLimits?.sevenDay.remainingPercentage, 58.8);
	assert.equal(sanitized.observation!.rateLimits?.fiveHour.usedPercentage, 23.5);
	assert.equal(sanitized.observation!.sessionIdHash?.length, 12);
	assert.equal(sanitized.observation!.effortLevel, "high");
	assert.equal(sanitized.observation!.modelId, "claude-opus-5-5");
	const serialized = JSON.stringify(sanitized.observation);
	for (const forbidden of ["C:/private/cwd/leak", "C:/private/transcript.jsonl", "raw-session-id-should-hash", "Opus"]) {
		assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
	}
	assert.equal(sanitized.observation!.accountBindingPresent, false);
	assert.equal(sanitized.observation!.measurementOriginTimestampPresent, false);

	const absent = sanitizeClaudeStatusLinePayload({ model: { id: "claude-opus-5-5" }, session_id: "x" }, { observedAt: NOW });
	assert.equal(absent.ok, false);
	assert.ok(absent.failures.includes("rate_limits_absent_before_first_api_response_or_non_subscriber"));
	const missingWeek = sanitizeClaudeStatusLinePayload(
		statusLineSample({ rate_limits: { five_hour: { used_percentage: 10, resets_at: Math.floor(Date.parse(NOW) / 1000) + 3600 } } }),
		{ observedAt: NOW },
	);
	assert.equal(missingWeek.ok, false);
	assert.ok(missingWeek.failures.includes("seven_day_absent"));
	const expired = sanitizeClaudeStatusLinePayload(
		statusLineSample({ rate_limits: { five_hour: { used_percentage: 10, resets_at: Math.floor(Date.parse(NOW) / 1000) - 1 }, seven_day: { used_percentage: 10, resets_at: Math.floor(Date.parse(NOW) / 1000) + 3600 } } }),
		{ observedAt: NOW },
	);
	assert.equal(expired.ok, false);
	assert.ok(expired.failures.includes("five_hour_reset_window_expired_or_past"));

	assert.equal(P06_CLAUDE_STATUSLINE_CAPABILITY.interactiveModeDocumented, true);
	assert.equal(P06_CLAUDE_STATUSLINE_CAPABILITY.printStreamJsonModeDocumented, false);
	assert.equal(P06_CLAUDE_STATUSLINE_CAPABILITY.rateLimitsPresentOnlyAfterFirstApiResponse, true);
	assert.equal(P06_CLAUDE_STATUSLINE_CAPABILITY.continuousUpdatesGuaranteed, false);
	assert.equal(P06_CLAUDE_STATUSLINE_CAPABILITY.supportsPreventivePreFirstCallGuaranteeAlone, false);
	assert.equal(P06_CLAUDE_STATUSLINE_CAPABILITY.currentQuotaPolicyV2Relaxed, false);
	assert.equal(P06_CLAUDE_STATUSLINE_CAPABILITY.liveC4Status, "blocked_no_verified_non_generative_preflight_source");

	const ipc = buildClaudeStatusLineIpcObservation(sanitized.observation!, {
		experimentRunId: "p06-claude-live-01",
		arm: "traditional",
		turnNumber: 1,
		accountLabel: "claude-abc123def456",
		subscriptionLabel: "claude-ai-pro",
	});
	assert.equal(ipc.sourceKind, "reactive_after_response_observation");
	assert.equal(ipc.bindingSource, "out_of_band_auth_status_and_run_config");
	assert.equal(ipc.acceptedAsPreventivePreflightSource, false);
	assert.equal(ipc.measurementOriginTimestampPresent, false);
});

function sandboxObservation(overrides: Partial<P06ClaudeSandboxObservation> = {}): P06ClaudeSandboxObservation {
	return {
		observedAt: NOW,
		platform: "win32",
		wsl2: { installed: true, defaultVersion: 2, defaultDistro: "docker-desktop", generalLinuxDistroAvailable: false },
		docker: { cliInstalled: true, desktopInstalled: true, daemonRunning: false },
		sandboxRuntime: { cliInstalled: false, betaResearchPreview: true, windowsNativeSupported: false },
		windowsSandboxAvailable: false,
		otherContainerOrVmReady: false,
		idupiCapsuleMechanismAvailable: true,
		...overrides,
	};
}

function completeSandboxProfile(arm: "traditional" | "poda"): P06ClaudeSandboxProfile {
	return {
		mechanism: "docker_container",
		arm,
		wholeProcessIsolation: true,
		coversClaudeProcess: true,
		coversMcpServers: true,
		coversHooks: true,
		coversDescendants: true,
		deniesOraclePath: true,
		deniesForeignCredentials: true,
		deniesOtherArmWorkspace: true,
		deniesOtherArmEngram: true,
		deniesHostHomeSecrets: true,
		writeRootsLimitedToRunWorkspaceConfigAndTmp: true,
		networkDefaultDeny: true,
		networkAllowlistConfigured: true,
		nonGenerativeNegativeProbeExecuted: true,
		nonGenerativeNegativeProbePassed: true,
		probeEvidenceRef: `negative-probe:${arm}`,
	};
}

test("P06-CLAUDE.2 C5: sandbox selector fails closed on current inventory, rejects Bash-only and requires equivalent whole-process profiles", () => {
	const current = selectP06ClaudeMinimalSandboxMechanism(sandboxObservation());
	assert.equal(current.mechanismAvailable, false);
	assert.equal(current.minimalMechanism, null);
	assert.equal(current.liveEligible, false);
	assert.ok(current.failures.includes("sandbox_runtime_srt_not_installed"));
	assert.ok(current.failures.includes("docker_cli_present_but_daemon_not_running"));
	assert.ok(current.failures.includes("no_general_linux_wsl2_distro_available"));
	assert.ok(current.failures.includes("sandboxed_bash_tool_is_not_whole_process_isolation"));

	const srtReady = selectP06ClaudeMinimalSandboxMechanism(
		sandboxObservation({
			wsl2: { installed: true, defaultVersion: 2, defaultDistro: "Ubuntu", generalLinuxDistroAvailable: true },
			sandboxRuntime: { cliInstalled: true, betaResearchPreview: true, windowsNativeSupported: false },
		}),
	);
	assert.equal(srtReady.mechanismAvailable, true);
	assert.equal(srtReady.minimalMechanism, "sandbox_runtime_srt_linux_wsl2");
	assert.equal(srtReady.liveEligible, false);
	const dockerReady = selectP06ClaudeMinimalSandboxMechanism(
		sandboxObservation({ docker: { cliInstalled: true, desktopInstalled: true, daemonRunning: true } }),
	);
	assert.equal(dockerReady.mechanismAvailable, true);
	assert.equal(dockerReady.minimalMechanism, "docker_container");

	const bashOnly = completeSandboxProfile("traditional");
	bashOnly.mechanism = "bash_sandbox_only";
	const bashEval = evaluateP06ClaudeWholeProcessSandboxProfile(bashOnly);
	assert.equal(bashEval.eligible, false);
	assert.ok(bashEval.failures.includes("mechanism_not_bash_sandbox_only"));

	const traditional = completeSandboxProfile("traditional");
	const poda = completeSandboxProfile("poda");
	assert.equal(evaluateP06ClaudeWholeProcessSandboxProfile(traditional).eligible, true);
	const eq = verifyP06ClaudeSandboxArmEquivalence(traditional, poda);
	assert.equal(eq.equivalent, true, eq.reasons.join("; "));
	const podaWeaker = { ...completeSandboxProfile("poda"), deniesOtherArmWorkspace: false };
	const notEq = verifyP06ClaudeSandboxArmEquivalence(traditional, podaWeaker);
	assert.equal(notEq.equivalent, false);
	assert.ok(notEq.reasons.some((r) => r.includes("profile_mismatch:deniesOtherArmWorkspace")));
	assert.ok(P06_CLAUDE_SANDBOX_REQUIREMENTS.mustCover.includes("mcp_servers"));
	assert.ok(P06_CLAUDE_SANDBOX_REQUIREMENTS.mustCover.includes("hooks"));
	assert.ok(P06_CLAUDE_SANDBOX_REQUIREMENTS.notAccepted.includes("bash_sandbox_only"));
});
