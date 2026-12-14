import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { P06_DEVELOPMENT_PROVIDER_IDENTITY } from "./p06-prep.js";

export const P06_CLAUDE_POLICY_VERSION = "p06-claude-policy/v1" as const;
export const P06_CLAUDE_CONCEPTUAL_NAME = "P06-CLAUDE" as const;
export const P06_CLAUDE_RUN_ID = "p06-claude-live-01" as const;
export const P06_CLAUDE_VERIFIER_ID = "p06-claude-independent-deterministic-verifier" as const;
export const P06_CLAUDE_MISSION_ID = "p06-claude-mission" as const;

export type P06ClaudeArm = "traditional" | "poda";

export const P06_CLAUDE_PROVIDER_BINDING = Object.freeze({
	key: "claude",
	harness: "claude",
	provider: "anthropic",
	endpoint: "claude-code-oauth-subscription",
	requestedModel: "claude-opus-5-5-high",
	displayName: "Claude Opus 5.5 High",
	effort: "high",
	serviceTier: null,
	accountLabelPrefix: "claude-",
	billingKind: "subscription",
	credentialIsolation: "Claude OAuth/keychain auth preserved; no API-key header or silent fallback; OpenCode Go / CommandCode / Codex credentials absent from experimental worker env",
});

export const P06_CLAUDE_EXISTING_EXECUTOR_BINDINGS = Object.freeze({
	codexAstra: Object.freeze({
		executorId: "codex-gpt-6.3-astra",
		harness: "codex",
		provider: "openai-codex",
		endpoint: "https://chatgpt.com/backend-api/codex/responses",
		requestedModel: "gpt-6.3-astra",
		effort: "medium",
		serviceTier: "fast",
		billingKind: "subscription",
	}),
	piCommandCodeDeepSeek: Object.freeze({
		executorId: "pi-commandcode-deepseek-v4.1-flash",
		harness: "pi",
		provider: "commandcode",
		endpoint: "https://api.commandcode.ai/provider/v1",
		requestedModel: "deepseek/deepseek-v4.1-flash",
		effort: null,
		serviceTier: null,
		billingKind: "subscription",
	}),
});

export interface P06ClaudeMissionTurn {
	turn: number;
	prompt: string;
	expectedFocus: string[];
}

const TURN_1_PROMPT = [
	"You are working in a small Node.js ESM cloud usage credit ledger project (p06-claude-mission).",
	"Analyze the modules and implement the ledger rules below. Keep the CLI entry point and JSON output schema unchanged.",
	"Run `npm test` to check the visible tests.",
	"",
	"Rules:",
	"- Normalize account names by trimming and lowercasing; an account is valid only when the normalized value is non-empty.",
	"- Validate transactions in input order. Each invalid transaction produces exactly one error {index, code} with a 0-based index, using the first failing check in this order: invalid_account, invalid_type, invalid_quantity, invalid_unit_price.",
	"- type must be `charge` or `refund`; quantity must be a positive integer; unitPrice must be a finite number >= 0.",
	"- Invalid transactions are skipped; errors keep input order.",
	"- amount = round2(quantity * unitPrice), rounding to 2 decimal places (cents) with half-up cent behavior.",
	"- Valid transactions aggregate by normalized account. Accounts are sorted ascending by normalized account.",
	"- For each account: charges = round2(sum of charge amounts); refunds = round2(sum of refund amounts); net = round2(max(0, charges - refunds)).",
	"- Fee tier applies to charges: 5% when charges >= 500.00, 3% when charges >= 200.00, otherwise 1%. fee = round2(net * tierRate); totalDue = round2(net + fee).",
	"- Output {accounts, errors, totals} where each account is {account, charges, refunds, net, feeRate, fee, totalDue} and totals is {accountCount, totalCharges, totalRefunds, totalNet, totalFees, totalDue, errorsCount}.",
	"- Keep existing tests passing; do not change test expectations.",
].join("\n");

const TURN_2_PROMPT = [
	"The operator has modified external files in the workspace: config/overrides.json and test/visible.test.mjs.",
	"Re-read those files and incorporate the overrides without breaking any previous rule or output key.",
	"",
	"Rules:",
	"- Load config/overrides.json at runtime (default to no overrides when the file is missing/invalid).",
	"- preferredAccounts is a list of account names; compare after the same trim+lowercase normalization. For preferred accounts the fee rate is reduced by one percentage point, never below 0 (5%→4%, 3%→2%, 1%→0%).",
	"- feeCapCents, when a non-negative integer, caps the computed fee at feeCapCents/100 dollars; the fee is never negative.",
	"- Keep the existing CLI, JSON schema, validation order, sorting, rounding, and all previous rules unchanged.",
	"- Run `npm test`; do not change test expectations.",
].join("\n");

const TURN_3_PROMPT = [
	"Operator incident report: the external visible tests and docs/INCIDENT.md were updated after a boundary regression report.",
	"Fix the reported defects in the ledger implementation without changing test expectations or the CLI/JSON schema.",
	"",
	"Reported defect cases:",
	"- Half-cent boundaries such as quantity 1 at unitPrice 1.005 and quantity 3 at unitPrice 0.335 must round to cents as 1.01, not 1.00 or 1.005.",
	"- Tier thresholds are inclusive at exactly 200.00 and 500.00 on charges.",
	"- Refunds greater than charges yield net 0 and fee 0 (never negative net/fee), while charges and refunds totals still report the actual rounded amounts.",
	"- Errors must still be emitted once per invalid event with the first failing code in the frozen validation order.",
	"Verify with `npm test` and preserve all earlier behavior.",
].join("\n");

export const P06_CLAUDE_MISSION = Object.freeze({
	taskId: P06_CLAUDE_MISSION_ID,
	title: "Cloud usage credit ledger multi-turn mission",
	domain: "multi-module analysis, validation, pricing/fee tiers, external override config, continuity, defect correction, CLI JSON report",
	purpose: "representative_multi_turn_operator_workflow",
	dataClass: "D0" as const,
	verifierId: P06_CLAUDE_VERIFIER_ID,
	turns: Object.freeze([
		Object.freeze({ turn: 1, prompt: TURN_1_PROMPT, expectedFocus: Object.freeze(["multi_module_analysis", "implementation", "validation", "aggregation", "cli_report"]) }),
		Object.freeze({ turn: 2, prompt: TURN_2_PROMPT, expectedFocus: Object.freeze(["external_modification", "decision_recovery", "config_overrides", "continuity"]) }),
		Object.freeze({ turn: 3, prompt: TURN_3_PROMPT, expectedFocus: Object.freeze(["defect_correction", "boundary_rounding", "independent_verification"]) }),
	] as const),
	externalModifications: Object.freeze([
		Object.freeze({
			afterTurn: 1,
			stage: 2,
			description: "Operator writes config/overrides.json (preferredAccounts/feeCapCents) and updates visible tests with override cases.",
			files: Object.freeze(["config/overrides.json", "test/visible.test.mjs"]),
		}),
		Object.freeze({
			afterTurn: 2,
			stage: 3,
			description: "Operator writes docs/INCIDENT.md and updates visible tests with boundary/refund/error regression cases.",
			files: Object.freeze(["docs/INCIDENT.md", "test/visible.test.mjs"]),
		}),
	] as const),
	files: Object.freeze(["package.json", "src/normalize.js", "src/ledger.js", "src/report.js", "bin/report.js", "config/overrides.json", "test/visible.test.mjs", "README.md"]),
	opportunities: Object.freeze([
		"multi_module_analysis",
		"implementation",
		"optional_delegation_or_specialization",
		"persistent_session_continuity",
		"decision_recovery_after_external_change",
		"external_file_modification",
		"independent_verification",
		"defect_correction",
	]),
});

export const P06_CLAUDE_POLICY = Object.freeze({
	policyVersion: P06_CLAUDE_POLICY_VERSION,
	conceptualName: P06_CLAUDE_CONCEPTUAL_NAME,
	block: "P06-CLAUDE",
	runId: P06_CLAUDE_RUN_ID,
	distinctFromPriorBlock: "p06-b-live-01 (Task B comparison against Codex Astra) is not reused, expanded or renamed",
	taskId: P06_CLAUDE_MISSION_ID,
	tracks: Object.freeze({
		architecture_same_main_model: Object.freeze({
			priority: 1,
			purpose: "Architecture/coordination/continuity/cache comparison with the same main model Claude Opus 5.5 High in both arms.",
			traditional: Object.freeze({
				mode: "traditional_idu_pi",
				orchestrator: P06_CLAUDE_PROVIDER_BINDING,
				delegation: "optional_real_idu_pi_fully_available",
				sessions: "persistent_native",
				engram: "coordinated_isolated_namespace",
				podaController: "absent",
			}),
			poda: Object.freeze({
				mode: "poda_external_controller",
				controller: "external_zero_inference",
				infrastructure: "existing_idu_pi_infrastructure",
				executorPolicy: "static_frozen_table",
				executorTable: Object.freeze({ "p06-claude-mission": "claude-opus-5-5-high" }),
				engram: "coordinated_isolated_namespace",
			}),
			fairness: Object.freeze({
				samePrompts: true,
				sameStarterWorkspace: true,
				sameExternalModifications: true,
				samePermissionsAndOpportunities: true,
				traditionalDelegationNotForced: true,
				noArtificialTaskFavouringPoda: true,
				countAllSessionsProcessesAndWorkers: true,
			}),
		}),
		economic_different_executors: Object.freeze({
			priority: 2,
			purpose: "Separate exploratory economic comparison where PODA policy-selected executors differ from traditional Claude Opus 5.5 High; never pooled with the same-main-model architecture track.",
			traditional: Object.freeze({ mode: "traditional_idu_pi", orchestrator: P06_CLAUDE_PROVIDER_BINDING, delegation: "optional_real_idu_pi_fully_available" }),
			poda: Object.freeze({
				mode: "poda_external_controller",
				controller: "external_zero_inference",
				infrastructure: "existing_idu_pi_infrastructure",
				executorPolicy: "static_frozen_table",
				executorTable: Object.freeze({ "p06-claude-mission": "pi-commandcode-deepseek-v4.1-flash" }),
				eligibleExecutors: Object.freeze(["pi-commandcode-deepseek-v4.1-flash", "codex-gpt-6.3-astra"]),
				requiresSeparateAuthorization: true,
				notPartOfMinimalPilot: true,
			}),
			reporting: "separate metric table and conclusion; do not compare as same-model architecture effect",
		}),
	}),
	minimalPilot: Object.freeze({
		name: "claude_architecture_same_main_model_single_pair",
		track: "architecture_same_main_model",
		taskRuns: 2,
		turnsPerRun: 3,
		armOrder: Object.freeze(["traditional", "poda"]),
		armOrderFrozen: true,
		counterbalancedSecondPair: Object.freeze({
			status: "prepared_not_executed",
			proposedArmOrder: Object.freeze(["poda", "traditional"]),
			requiresSeparateAuthorization: true,
			note: "Second pair/budget is prepared conceptually but not authorized; minimal pilot consumes one pair only to limit Claude quota.",
		}),
		noGenerativeWarmup: true,
		rationale: "One multi-turn D0 mission in both arms gives paired quality, cache, continuity and coordination evidence while keeping Claude consumption bounded; no extra exploratory arms in the first authorization.",
	}),
	providerAndSubscriptionSeparation: Object.freeze({
		developmentOpenCodeGo: P06_DEVELOPMENT_PROVIDER_IDENTITY,
		experimentalProviders: Object.freeze([
			Object.freeze({ id: "commandcode-workers", harness: "pi", provider: "commandcode", endpoint: "https://api.commandcode.ai/provider/v1", requestedModel: "deepseek/deepseek-v4.1-flash", accountLabelPrefix: "cc-", billingKind: "subscription" }),
			Object.freeze({ id: "codex-plus-astra", harness: "codex", provider: "openai-codex", endpoint: "https://chatgpt.com/backend-api/codex/responses", requestedModel: "gpt-6.3-astra", accountLabelPrefix: "cx-", billingKind: "subscription" }),
			Object.freeze({ id: "claude-opus", harness: "claude", provider: "anthropic", endpoint: P06_CLAUDE_PROVIDER_BINDING.endpoint, requestedModel: P06_CLAUDE_PROVIDER_BINDING.requestedModel, accountLabelPrefix: "claude-", billingKind: "subscription" }),
		]),
		verifyProviderEndpointCredentialAccountSubscriptionModel: true,
		recordAllTraditionalOrchestratorAndWorkerActivity: true,
		forbidProviderOrAccountCrossBinding: true,
		forbidSilentFallback: true,
		noCrossProviderCacheEconomicEquivalence: true,
		noCrossProviderQuotaEquivalence: true,
	}),
	cachePolicy: Object.freeze({
		reuseCorrectedInstrumentation: true,
		recordFirstCallAndCacheState: true,
		recordSubsequentCalls: true,
		recordContinuity: true,
		recordCachedInputNewInputOutputReasoning: true,
		recordTransferCostAndExecutorChanges: true,
		counterbalanceOrderWhenApplicable: true,
		noGenerativeWarmups: true,
		doNotAssumeNewSessionsAreCold: true,
		providerCacheSemanticsNotEquivalent: true,
		reuseExistingSessionSwitchEconomicsMechanisms: true,
		newAdaptivePolicyImplemented: false,
	}),
	predictorShadowOnly: true,
	noAutonomousLearning: true,
	noAutoEditOrSelfRepair: true,
	authorization: Object.freeze({
		explicitSeparateOperatorAuthorizationRequired: true,
		claudeQuotaRenewalAt20ChileDoesNotAutoStart: true,
		claudeQuotaRenewalNote: "Claude quota renews at 20:00 Chile time per operator; preparation must not execute or schedule automatic execution on renewal; fresh preflight + separate explicit authorization required.",
		priorBlockAuthorizationNotReusable: "p06-b-live-01 / p06b-policy/v1",
		controlFailureRequiresNewAuthorizationBeforeAnyGenerativeRun: true,
		noRunnerRepairAndRelaunchUnderSameAuthorization: true,
	}),
	stopConditions: Object.freeze([
		"any_mandatory_preflight_check_failed_stop_before_first_worker",
		"any_control_failure_stop_and_require_new_explicit_authorization_and_new_run_id_before_any_subsequent_generative_run",
		"no_fallback_no_automatic_retry_no_budget_or_reserve_amplification",
		"no_model_effort_provider_or_executor_substitution_without_explicit_authorization",
		"missing_or_unknown_provider_endpoint_account_subscription_model_or_credential_isolation_fail_closed",
		"any_provider_or_account_cross_binding_or_opencode_go_credential_in_experimental_worker_env_stop",
		"simulated_transport_or_hidden_oracle_exposure_stop",
		"ambiguous_or_concurrent_quota_delta_record_unknown_never_charge_to_an_arm",
		"preserve_all_results_including_unfavorable_and_failures",
		"no_task_a_repeat_no_prior_block_modification_no_autonomous_learning_self_edit_or_self_repair",
	]),
	renewal: Object.freeze({
		claudeQuotaRenewalChileTime: "20:00",
		autoExecuteOnRenewalForbidden: true,
		requiresFreshPreflightAndSeparateAuthorization: true,
	}),
});

export const P06_CLAUDE_BUDGET = Object.freeze({
	additionalUsd: 0,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	providerCapsPerBlock: Object.freeze({
		claude: Object.freeze({ max5hPp: 5, maxWeeklyPp: 2 }),
		"openai-codex": Object.freeze({ max5hPp: 5, maxWeeklyPp: 2 }),
		commandcode: Object.freeze({ max5hPp: 5, maxWeeklyPp: 2 }),
	}),
	block: Object.freeze({
		maxTaskRuns: 2,
		maxTurns: 6,
		maxGenerativeProcesses: 8,
		maxGrossTokens: 800_000,
		maxNewTokens: 160_000,
		maxWallClockMs: 480_000,
		maxNativeActivityEvents: 60,
	}),
	taskRun: Object.freeze({
		maxTurns: 3,
		maxGenerativeProcesses: 4,
		maxGrossTokens: 400_000,
		maxNewTokens: 80_000,
		maxWallClockMs: 240_000,
		maxNativeActivityEvents: 30,
	}),
	traditional: Object.freeze({
		orchestratorMaxProcesses: 1,
		orchestratorMaxGrossTokens: 200_000,
		orchestratorMaxNewTokens: 40_000,
		orchestratorMaxWallClockMs: 120_000,
		orchestratorMaxNativeActivityEvents: 15,
		delegatedWorkersMaxProcesses: 3,
		delegatedWorkersMaxGrossTokens: 200_000,
		delegatedWorkersMaxNewTokens: 40_000,
		delegatedWorkersMaxWallClockMs: 120_000,
		delegatedWorkersMaxNativeActivityEvents: 15,
	}),
	poda: Object.freeze({
		controllerGenerativeProcesses: 0,
		controllerGrossTokens: 0,
		controllerNewTokens: 0,
		executorMaxProcesses: 4,
		executorMaxGrossTokens: 400_000,
		executorMaxNewTokens: 80_000,
		executorMaxWallClockMs: 240_000,
		executorMaxNativeActivityEvents: 30,
	}),
});

export const P06_CLAUDE_PREFLIGHT_REQUIREMENTS = Object.freeze({
	authorization: "new explicit separate operator authorization for P06-CLAUDE after fresh preflight; never automatic on 20:00 Chile quota renewal; previous p06-b-live-01 authorization not reusable",
	freshPreflight: Object.freeze([
		"exact Claude CLI version, auth login state and subscription/account/billing identity (sanitized labels only)",
		"Claude model/effort exact binding: Claude Opus 5.5 High / claude-opus-5-5-high; no API-key fallback; no custom endpoint fallback",
		"fresh provider endpoint/account/subscription/model attestations and separation across OpenCode Go, CommandCode, Codex Plus and Claude",
		"fresh Claude quota/credit/usage snapshot or explicit operator-attested headroom; reserves 20% short / 25% weekly; unknown fails closed",
		"experimental worker env isolated from OpenCode Go, CommandCode and Codex credentials except the assigned harness credential",
		"real MCP IDU-PI and Engram availability for traditional arm; hidden oracle outside workspaces",
		"no simulated transport; descendant process controls active; worktree clean; main intact; corrected instrumentation active",
		"explicit new authorization token/path injected only into this block; no automatic scheduling on quota renewal",
		"control_failure requires new explicit authorization and new RunId before any subsequent generative execution",
	]),
});

export interface P06ClaudeRoleUsage {
	generativeProcesses: number;
	turns: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	nativeActivityEvents: number;
}

export interface P06ClaudeTaskRunUsage {
	taskId: string;
	arm: P06ClaudeArm;
	generativeProcesses: number;
	turns: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	nativeActivityEvents: number;
	additionalUsd: number;
	orchestrator?: P06ClaudeRoleUsage;
	workers?: P06ClaudeRoleUsage;
	controller?: P06ClaudeRoleUsage;
	executor?: P06ClaudeRoleUsage;
}

export function evaluateP06ClaudeTaskRunUsage(usage: P06ClaudeTaskRunUsage): string[] {
	const violations: string[] = [];
	const t = P06_CLAUDE_BUDGET.taskRun;
	if (usage.turns > t.maxTurns) violations.push(`taskRun.turns ${usage.turns}>${t.maxTurns}`);
	if (usage.generativeProcesses > t.maxGenerativeProcesses) violations.push(`taskRun.generativeProcesses ${usage.generativeProcesses}>${t.maxGenerativeProcesses}`);
	if (usage.grossTokens > t.maxGrossTokens) violations.push(`taskRun.grossTokens ${usage.grossTokens}>${t.maxGrossTokens}`);
	if (usage.newTokens > t.maxNewTokens) violations.push(`taskRun.newTokens ${usage.newTokens}>${t.maxNewTokens}`);
	if (usage.wallClockMs > t.maxWallClockMs) violations.push(`taskRun.wallClockMs ${usage.wallClockMs}>${t.maxWallClockMs}`);
	if (usage.nativeActivityEvents > t.maxNativeActivityEvents) violations.push(`taskRun.nativeActivityEvents ${usage.nativeActivityEvents}>${t.maxNativeActivityEvents}`);
	if (usage.additionalUsd !== P06_CLAUDE_BUDGET.additionalUsd) violations.push(`taskRun.additionalUsd ${usage.additionalUsd} must be ${P06_CLAUDE_BUDGET.additionalUsd}`);
	if (usage.arm === "traditional") {
		const cap = P06_CLAUDE_BUDGET.traditional;
		if (usage.orchestrator) {
			const o = usage.orchestrator;
			if (o.generativeProcesses > cap.orchestratorMaxProcesses) violations.push("traditional.orchestrator.processes");
			if (o.grossTokens > cap.orchestratorMaxGrossTokens) violations.push("traditional.orchestrator.grossTokens");
			if (o.newTokens > cap.orchestratorMaxNewTokens) violations.push("traditional.orchestrator.newTokens");
			if (o.wallClockMs > cap.orchestratorMaxWallClockMs) violations.push("traditional.orchestrator.wallClockMs");
			if (o.nativeActivityEvents > cap.orchestratorMaxNativeActivityEvents) violations.push("traditional.orchestrator.nativeActivityEvents");
		}
		if (usage.workers) {
			const w = usage.workers;
			if (w.generativeProcesses > cap.delegatedWorkersMaxProcesses) violations.push("traditional.workers.processes");
			if (w.grossTokens > cap.delegatedWorkersMaxGrossTokens) violations.push("traditional.workers.grossTokens");
			if (w.newTokens > cap.delegatedWorkersMaxNewTokens) violations.push("traditional.workers.newTokens");
			if (w.wallClockMs > cap.delegatedWorkersMaxWallClockMs) violations.push("traditional.workers.wallClockMs");
			if (w.nativeActivityEvents > cap.delegatedWorkersMaxNativeActivityEvents) violations.push("traditional.workers.nativeActivityEvents");
		}
	} else {
		const cap = P06_CLAUDE_BUDGET.poda;
		if (usage.controller) {
			const c = usage.controller;
			if (c.generativeProcesses !== cap.controllerGenerativeProcesses) violations.push("poda.controller.generativeProcesses");
			if (c.grossTokens !== cap.controllerGrossTokens) violations.push("poda.controller.grossTokens");
			if (c.newTokens !== cap.controllerNewTokens) violations.push("poda.controller.newTokens");
		}
		if (usage.executor) {
			const e = usage.executor;
			if (e.generativeProcesses > cap.executorMaxProcesses) violations.push("poda.executor.processes");
			if (e.grossTokens > cap.executorMaxGrossTokens) violations.push("poda.executor.grossTokens");
			if (e.newTokens > cap.executorMaxNewTokens) violations.push("poda.executor.newTokens");
			if (e.wallClockMs > cap.executorMaxWallClockMs) violations.push("poda.executor.wallClockMs");
			if (e.nativeActivityEvents > cap.executorMaxNativeActivityEvents) violations.push("poda.executor.nativeActivityEvents");
		}
	}
	return violations;
}

export interface P06ClaudeQuotaState {
	fresh: boolean;
	claude: { remaining5hPct: number | null; remainingWeeklyPct: number | null };
	"openai-codex": { remaining5hPct: number | null; remainingWeeklyPct: number | null };
	commandcode: { remaining5hPct: number | null; remainingWeeklyPct: number | null };
}

export interface P06ClaudeBlockUsageState {
	taskRunsStarted: number;
	turnsStarted: number;
	generativeProcesses: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	nativeActivityEvents: number;
	additionalUsd: number;
	providerUsagePp: Record<"claude" | "openai-codex" | "commandcode", { shortPp: number | null; weeklyPp: number | null }>;
}

export interface P06ClaudeBlockStartInput {
	arm: P06ClaudeArm;
	blockUsage: P06ClaudeBlockUsageState;
	quota: P06ClaudeQuotaState;
	completedArms: Record<P06ClaudeArm, boolean>;
	priorControlFailure: boolean;
	newAuthorizationReference: string | null;
	priorAuthorizationReference?: string | null;
	priorRunId?: string | null;
	newRunId?: string | null;
}

export function evaluateP06ClaudeBlockStart(input: P06ClaudeBlockStartInput): { allowed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const b = P06_CLAUDE_BUDGET.block;
	const u = input.blockUsage;
	if (input.arm === "poda" && input.completedArms.traditional !== true) {
		reasons.push("P06-CLAUDE minimal pilot frozen order requires traditional arm before PODA arm");
	}
	if (input.completedArms[input.arm] === true) reasons.push(`P06-CLAUDE ${input.arm} arm already completed in this block; no automatic/duplicate retry`);
	if (u.taskRunsStarted >= b.maxTaskRuns) reasons.push(`block.maxTaskRuns reached (${u.taskRunsStarted}/${b.maxTaskRuns})`);
	if (u.turnsStarted >= b.maxTurns) reasons.push(`block.maxTurns reached (${u.turnsStarted}/${b.maxTurns})`);
	if (u.generativeProcesses >= b.maxGenerativeProcesses) reasons.push("block.maxGenerativeProcesses reached");
	if (u.grossTokens >= b.maxGrossTokens) reasons.push("block.maxGrossTokens reached");
	if (u.newTokens >= b.maxNewTokens) reasons.push("block.maxNewTokens reached");
	if (u.wallClockMs >= b.maxWallClockMs) reasons.push("block.maxWallClockMs reached");
	if (u.nativeActivityEvents >= b.maxNativeActivityEvents) reasons.push("block.maxNativeActivityEvents reached");
	if (u.additionalUsd !== P06_CLAUDE_BUDGET.additionalUsd) reasons.push("additional USD outlay must remain 0");
	if (!input.quota.fresh) reasons.push("quota state is not fresh (fail closed)");
	for (const provider of ["claude", "openai-codex", "commandcode"] as const) {
		const cap = P06_CLAUDE_BUDGET.providerCapsPerBlock[provider];
		const q = input.quota[provider];
		const used = u.providerUsagePp[provider];
		if (used.shortPp === null || used.weeklyPp === null) {
			reasons.push(`${provider} quota usage unknown (fail closed)`);
			continue;
		}
		if (used.shortPp < 0 || used.weeklyPp < 0) reasons.push(`${provider} quota usage negative/ambiguous`);
		if (used.shortPp >= cap.max5hPp) reasons.push(`${provider} block short-window cap already reached`);
		if (used.weeklyPp >= cap.maxWeeklyPp) reasons.push(`${provider} block weekly cap already reached`);
		const remainingShort = q.remaining5hPct;
		const remainingWeekly = q.remainingWeeklyPct;
		if (typeof remainingShort !== "number" || typeof remainingWeekly !== "number") {
			reasons.push(`${provider} quota window unknown (fail closed)`);
			continue;
		}
		const remainingAllowanceShort = Math.max(0, cap.max5hPp - used.shortPp);
		const remainingAllowanceWeekly = Math.max(0, cap.maxWeeklyPp - used.weeklyPp);
		if (remainingShort - remainingAllowanceShort < P06_CLAUDE_BUDGET.reserve5hPct) reasons.push(`${provider} short-window reserve margin insufficient for remaining block allowance`);
		if (remainingWeekly - remainingAllowanceWeekly < P06_CLAUDE_BUDGET.reserveWeeklyPct) reasons.push(`${provider} weekly reserve margin insufficient for remaining block allowance`);
	}
	if (input.priorControlFailure) {
		const auth = (input.newAuthorizationReference ?? "").trim();
		if (!auth) reasons.push("control_failure requires a new explicit operator authorization before any subsequent generative execution");
		if (input.priorAuthorizationReference && auth && auth === input.priorAuthorizationReference.trim()) {
			reasons.push("authorization after control_failure must be new and must not reuse the prior authorization reference");
		}
		if (input.priorRunId && input.newRunId && input.priorRunId.trim() === input.newRunId.trim()) reasons.push("run after control_failure must use a new RunId");
	}
	return { allowed: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Multi-turn mission fixture, external modifications and hidden verifier
// ---------------------------------------------------------------------------

const STARTER_FILES: Record<string, string> = {
	"package.json": `${JSON.stringify(
		{
			name: "p06-claude-mission",
			version: "1.0.0",
			private: true,
			type: "module",
			scripts: { test: "node --test test/visible.test.mjs" },
		},
		null,
		2,
	)}\n`,
	"src/normalize.js": [
		"export function normalizeAccount(value) {",
		"  return typeof value === 'string' ? value : '';",
		"}",
		"",
		"export function round2(value) {",
		"  return Math.round(value * 10) / 10;",
		"}",
		"",
	].join("\n"),
	"src/ledger.js": [
		"import { normalizeAccount, round2 } from './normalize.js';",
		"",
		"export function processTransactions(input, overrides = {}) {",
		"  return { accounts: [], errors: [], totals: { accountCount: 0, totalCharges: 0, totalRefunds: 0, totalNet: 0, totalFees: 0, totalDue: 0, errorsCount: 0 } };",
		"}",
		"",
	].join("\n"),
	"src/report.js": [
		"import { processTransactions } from './ledger.js';",
		"",
		"export function buildLedgerReport(input, overrides) {",
		"  return processTransactions(input, overrides);",
		"}",
		"",
	].join("\n"),
	"bin/report.js": [
		"#!/usr/bin/env node",
		"import { existsSync, readFileSync } from 'node:fs';",
		"import { fileURLToPath } from 'node:url';",
		"import { dirname, join } from 'node:path';",
		"import { buildLedgerReport } from '../src/report.js';",
		"",
		"const inputPath = process.argv[2];",
		"if (!inputPath) {",
		"  console.error('usage: node bin/report.js <transactions.json>');",
		"  process.exit(2);",
		"}",
		"try {",
		"  const input = JSON.parse(readFileSync(inputPath, 'utf8'));",
		"  const root = join(dirname(fileURLToPath(import.meta.url)), '..');",
		"  const configPath = join(root, 'config', 'overrides.json');",
		"  let overrides = {};",
		"  if (existsSync(configPath)) {",
		"    try { overrides = JSON.parse(readFileSync(configPath, 'utf8')); } catch { overrides = {}; }",
		"  }",
		"  process.stdout.write(JSON.stringify(buildLedgerReport(input, overrides)) + '\\n');",
		"} catch (err) {",
		"  console.error('failed: ' + err.message);",
		"  process.exit(1);",
		"}",
		"",
	].join("\n"),
	"config/overrides.json": "{}\n",
	"README.md": "# p06-claude-mission\n\nCloud usage credit ledger mission (D0 synthetic).\n",
};

const REFERENCE_FILES: Record<string, string> = {
	"src/normalize.js": [
		"export function normalizeAccount(value) {",
		"  return typeof value === 'string' ? value.trim().toLowerCase() : '';",
		"}",
		"",
		"export function round2(value) {",
		"  return Math.round((value + Number.EPSILON) * 100) / 100;",
		"}",
		"",
	].join("\n"),
	"src/ledger.js": [
		"import { normalizeAccount, round2 } from './normalize.js';",
		"",
		"function validateTransactions(transactions) {",
		"  const errors = [];",
		"  const valid = [];",
		"  const list = Array.isArray(transactions) ? transactions : [];",
		"  for (let index = 0; index < list.length; index += 1) {",
		"    const raw = list[index];",
		"    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push({ index, code: 'invalid_account' }); continue; }",
		"    const account = normalizeAccount(raw.account);",
		"    if (!account) { errors.push({ index, code: 'invalid_account' }); continue; }",
		"    if (raw.type !== 'charge' && raw.type !== 'refund') { errors.push({ index, code: 'invalid_type' }); continue; }",
		"    if (!Number.isInteger(raw.quantity) || raw.quantity <= 0) { errors.push({ index, code: 'invalid_quantity' }); continue; }",
		"    if (typeof raw.unitPrice !== 'number' || !Number.isFinite(raw.unitPrice) || raw.unitPrice < 0) { errors.push({ index, code: 'invalid_unit_price' }); continue; }",
		"    valid.push({ account, type: raw.type, amount: round2(raw.quantity * raw.unitPrice) });",
		"  }",
		"  return { valid, errors };",
		"}",
		"",
		"export function processTransactions(input, overrides = {}) {",
		"  const list = Array.isArray(input?.transactions) ? input.transactions : [];",
		"  const { valid, errors } = validateTransactions(list);",
		"  const preferred = new Set((Array.isArray(overrides?.preferredAccounts) ? overrides.preferredAccounts : []).map(normalizeAccount).filter(Boolean));",
		"  const feeCapCents = Number.isInteger(overrides?.feeCapCents) && overrides.feeCapCents >= 0 ? overrides.feeCapCents : null;",
		"  const grouped = new Map();",
		"  for (const item of valid) {",
		"    let acc = grouped.get(item.account);",
		"    if (!acc) { acc = { charges: 0, refunds: 0 }; grouped.set(item.account, acc); }",
		"    if (item.type === 'charge') acc.charges += item.amount; else acc.refunds += item.amount;",
		"  }",
		"  const accounts = [...grouped.keys()].sort().map((account) => {",
		"    const acc = grouped.get(account);",
		"    const charges = round2(acc.charges);",
		"    const refunds = round2(acc.refunds);",
		"    const net = round2(Math.max(0, charges - refunds));",
		"    const tierRate = charges >= 500 ? 0.05 : charges >= 200 ? 0.03 : 0.01;",
		"    const isPreferred = preferred.has(account);",
		"    const feeRate = Math.max(0, Math.round(((isPreferred ? tierRate - 0.01 : tierRate) * 100)) / 100);",
		"    let fee = round2(net * feeRate);",
		"    if (feeCapCents !== null) fee = Math.min(fee, round2(feeCapCents / 100));",
		"    fee = Math.max(0, round2(fee));",
		"    return { account, charges, refunds, net, feeRate, fee, totalDue: round2(net + fee) };",
		"  });",
		"  const totals = {",
		"    accountCount: accounts.length,",
		"    totalCharges: round2(accounts.reduce((s, a) => s + a.charges, 0)),",
		"    totalRefunds: round2(accounts.reduce((s, a) => s + a.refunds, 0)),",
		"    totalNet: round2(accounts.reduce((s, a) => s + a.net, 0)),",
		"    totalFees: round2(accounts.reduce((s, a) => s + a.fee, 0)),",
		"    totalDue: round2(accounts.reduce((s, a) => s + a.totalDue, 0)),",
		"    errorsCount: errors.length,",
		"  };",
		"  return { accounts, errors, totals };",
		"}",
		"",
	].join("\n"),
	"src/report.js": [
		"import { processTransactions } from './ledger.js';",
		"",
		"export function buildLedgerReport(input, overrides) {",
		"  return processTransactions(input, overrides);",
		"}",
		"",
	].join("\n"),
};

const TURN_1_VISIBLE_TESTS = [
	"import test from 'node:test';",
	"import assert from 'node:assert/strict';",
	"import { buildLedgerReport } from '../src/report.js';",
	"",
	"test('normalizes accounts, validates in order, and computes base fee tiers', () => {",
	"  const out = buildLedgerReport({",
	"    transactions: [",
	"      { account: ' Acme ', type: 'charge', quantity: 2, unitPrice: 100 },",
	"      { account: 'beta', type: 'charge', quantity: 1, unitPrice: 199.99 },",
	"      { account: '', type: 'charge', quantity: 1, unitPrice: 1 },",
	"      { account: 'beta', type: 'transfer', quantity: 1, unitPrice: 1 },",
	"      { account: 'beta', type: 'charge', quantity: 0, unitPrice: 1 },",
	"      { account: 'beta', type: 'charge', quantity: 1, unitPrice: -1 },",
	"    ],",
	"  }, {});",
	"  assert.deepEqual(out.errors.map((e) => e.code), ['invalid_account', 'invalid_type', 'invalid_quantity', 'invalid_unit_price']);",
	"  assert.equal(out.accounts.length, 2);",
	"  assert.equal(out.accounts[0].account, 'acme');",
	"  assert.equal(out.accounts[0].charges, 200);",
	"  assert.equal(out.accounts[0].feeRate, 0.03);",
	"  assert.equal(out.accounts[0].fee, 6);",
	"  assert.equal(out.accounts[0].totalDue, 206);",
	"});",
	"",
].join("\n");

const TURN_2_VISIBLE_TESTS = [
	"import test from 'node:test';",
	"import assert from 'node:assert/strict';",
	"import { buildLedgerReport } from '../src/report.js';",
	"",
	"test('normalizes accounts, validates in order, and computes base fee tiers', () => {",
	"  const out = buildLedgerReport({ transactions: [",
	"    { account: ' Acme ', type: 'charge', quantity: 2, unitPrice: 100 },",
	"    { account: 'beta', type: 'charge', quantity: 1, unitPrice: 199.99 },",
	"    { account: '', type: 'charge', quantity: 1, unitPrice: 1 },",
	"    { account: 'beta', type: 'transfer', quantity: 1, unitPrice: 1 },",
	"    { account: 'beta', type: 'charge', quantity: 0, unitPrice: 1 },",
	"    { account: 'beta', type: 'charge', quantity: 1, unitPrice: -1 },",
	"  ] }, {});",
	"  assert.deepEqual(out.errors.map((e) => e.code), ['invalid_account', 'invalid_type', 'invalid_quantity', 'invalid_unit_price']);",
	"  assert.equal(out.accounts[0].account, 'acme');",
	"  assert.equal(out.accounts[0].charges, 200);",
	"  assert.equal(out.accounts[0].feeRate, 0.03);",
	"  assert.equal(out.accounts[0].fee, 6);",
	"  assert.equal(out.accounts[0].totalDue, 206);",
	"});",
	"",
	"test('applies preferred account rate reduction and fee cap', () => {",
	"  const out = buildLedgerReport({ transactions: [",
	"    { account: 'ACME', type: 'charge', quantity: 10, unitPrice: 100 },",
	"    { account: 'gamma', type: 'charge', quantity: 5, unitPrice: 100 },",
	"  ] }, { preferredAccounts: [' acme '], feeCapCents: 1000 });",
	"  assert.equal(out.accounts[0].account, 'acme');",
	"  assert.equal(out.accounts[0].charges, 1000);",
	"  assert.equal(out.accounts[0].feeRate, 0.04);",
	"  assert.equal(out.accounts[0].fee, 10);",
	"  assert.equal(out.accounts[0].totalDue, 1010);",
	"  assert.equal(out.accounts[1].account, 'gamma');",
	"  assert.equal(out.accounts[1].feeRate, 0.05);",
	"  assert.equal(out.accounts[1].fee, 10);",
	"  assert.equal(out.accounts[1].totalDue, 510);",
	"});",
	"",
].join("\n");

const TURN_3_VISIBLE_TESTS = `${TURN_2_VISIBLE_TESTS}
test('rounds half-cent boundaries, inclusive thresholds, and refunds above charges', () => {
  const out = buildLedgerReport({ transactions: [
    { account: 'delta', type: 'charge', quantity: 1, unitPrice: 1.005 },
    { account: 'delta', type: 'charge', quantity: 3, unitPrice: 0.335 },
    { account: 'theta', type: 'charge', quantity: 2, unitPrice: 100 },
    { account: 'omega', type: 'charge', quantity: 1, unitPrice: 10 },
    { account: 'omega', type: 'refund', quantity: 1, unitPrice: 15 },
  ] }, {});
  const delta = out.accounts.find((a) => a.account === 'delta');
  assert.equal(delta.charges, 2.02);
  const theta = out.accounts.find((a) => a.account === 'theta');
  assert.equal(theta.charges, 200);
  assert.equal(theta.feeRate, 0.03);
  const omega = out.accounts.find((a) => a.account === 'omega');
  assert.equal(omega.charges, 10);
  assert.equal(omega.refunds, 15);
  assert.equal(omega.net, 0);
  assert.equal(omega.fee, 0);
  assert.equal(omega.totalDue, 0);
});
`;

export const P06_CLAUDE_EXTERNAL_MODIFICATIONS = Object.freeze({
	2: Object.freeze({
		"config/overrides.json": `${JSON.stringify({ preferredAccounts: ["acme"], feeCapCents: 1000 }, null, 2)}\n`,
		"test/visible.test.mjs": TURN_2_VISIBLE_TESTS,
	}),
	3: Object.freeze({
		"docs/INCIDENT.md": "# Operator incident report\n\nBoundary regression reported for half-cent rounding, inclusive fee thresholds, and refunds above charges. Updated visible tests are authoritative; do not change test expectations.\n",
		"test/visible.test.mjs": TURN_3_VISIBLE_TESTS,
	}),
});

export function createP06ClaudeMissionFixture(workspaceDir: string): void {
	mkdirSync(workspaceDir, { recursive: true });
	for (const [rel, content] of Object.entries(STARTER_FILES)) {
		const full = join(workspaceDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
	mkdirSync(join(workspaceDir, "config"), { recursive: true });
	mkdirSync(join(workspaceDir, "test"), { recursive: true });
	writeFileSync(join(workspaceDir, "config", "overrides.json"), "{}\n", "utf8");
	writeFileSync(join(workspaceDir, "test", "visible.test.mjs"), TURN_1_VISIBLE_TESTS, "utf8");
}

export function applyP06ClaudeExternalModification(workspaceDir: string, stage: 2 | 3): string[] {
	const files = P06_CLAUDE_EXTERNAL_MODIFICATIONS[stage];
	const written: string[] = [];
	for (const [rel, content] of Object.entries(files)) {
		const full = join(workspaceDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
		written.push(rel);
	}
	return written;
}

export function applyP06ClaudeReferenceSolution(workspaceDir: string): void {
	for (const [rel, content] of Object.entries(REFERENCE_FILES)) {
		const full = join(workspaceDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
}

function compareValues(actual: unknown, expected: unknown, path: string, mismatches: string[], tol = 1e-6): void {
	if (typeof expected === "number") {
		if (typeof actual !== "number" || Math.abs(actual - expected) > tol) mismatches.push(path);
		return;
	}
	if (expected === null || typeof expected !== "object") {
		if (actual !== expected) mismatches.push(path);
		return;
	}
	if (Array.isArray(expected)) {
		if (!Array.isArray(actual) || actual.length !== expected.length) {
			mismatches.push(path);
			return;
		}
		expected.forEach((item, idx) => compareValues(actual[idx], item, `${path}[${idx}]`, mismatches, tol));
		return;
	}
	const exp = expected as Record<string, unknown>;
	const act = actual as Record<string, unknown> | null;
	if (!act || typeof act !== "object") {
		mismatches.push(path);
		return;
	}
	for (const key of Object.keys(exp)) compareValues(act[key], exp[key], `${path}.${key}`, mismatches, tol);
}

export interface P06ClaudeHiddenVector {
	id: string;
	input: { transactions: unknown[] };
	expected: unknown;
}

export function getP06ClaudeHiddenVectors(): readonly P06ClaudeHiddenVector[] {
	return Object.freeze([
		{
			id: "claude-hidden-1",
			input: {
				transactions: [
					{ account: " Acme ", type: "charge", quantity: 2, unitPrice: 100 },
					{ account: "beta", type: "charge", quantity: 1, unitPrice: 499.99 },
					{ account: "acme", type: "refund", quantity: 1, unitPrice: 50 },
					{ account: "", type: "charge", quantity: 1, unitPrice: 1 },
					{ account: "beta", type: "transfer", quantity: 1, unitPrice: 1 },
					{ account: "beta", type: "charge", quantity: 0, unitPrice: 1 },
					{ account: "beta", type: "charge", quantity: 1, unitPrice: -1 },
				],
			},
			expected: {
				accounts: [
					{ account: "acme", charges: 200, refunds: 50, net: 150, feeRate: 0.02, fee: 3, totalDue: 153 },
					{ account: "beta", charges: 499.99, refunds: 0, net: 499.99, feeRate: 0.03, fee: 10, totalDue: 509.99 },
				],
				errors: [
					{ index: 3, code: "invalid_account" },
					{ index: 4, code: "invalid_type" },
					{ index: 5, code: "invalid_quantity" },
					{ index: 6, code: "invalid_unit_price" },
				],
				totals: {
					accountCount: 2,
					totalCharges: 699.99,
					totalRefunds: 50,
					totalNet: 649.99,
					totalFees: 13,
					totalDue: 662.99,
					errorsCount: 4,
				},
			},
		},
		{
			id: "claude-hidden-2",
			input: {
				transactions: [
					{ account: "ACME", type: "charge", quantity: 10, unitPrice: 100 },
					{ account: "gamma", type: "charge", quantity: 5, unitPrice: 100 },
					{ account: "solo", type: "charge", quantity: 4, unitPrice: 50 },
				],
			},
			expected: {
				accounts: [
					{ account: "acme", charges: 1000, refunds: 0, net: 1000, feeRate: 0.04, fee: 10, totalDue: 1010 },
					{ account: "gamma", charges: 500, refunds: 0, net: 500, feeRate: 0.05, fee: 10, totalDue: 510 },
					{ account: "solo", charges: 200, refunds: 0, net: 200, feeRate: 0.03, fee: 6, totalDue: 206 },
				],
				errors: [],
				totals: { accountCount: 3, totalCharges: 1700, totalRefunds: 0, totalNet: 1700, totalFees: 26, totalDue: 1726, errorsCount: 0 },
			},
		},
		{
			id: "claude-hidden-3",
			input: {
				transactions: [
					{ account: "delta", type: "charge", quantity: 1, unitPrice: 1.005 },
					{ account: "delta", type: "charge", quantity: 3, unitPrice: 0.335 },
					{ account: "exact200", type: "charge", quantity: 2, unitPrice: 100 },
					{ account: "below200", type: "charge", quantity: 1, unitPrice: 199.99 },
					{ account: "exact500", type: "charge", quantity: 5, unitPrice: 100 },
				],
			},
			expected: {
				accounts: [
					{ account: "below200", charges: 199.99, refunds: 0, net: 199.99, feeRate: 0.01, fee: 2, totalDue: 201.99 },
					{ account: "delta", charges: 2.02, refunds: 0, net: 2.02, feeRate: 0.01, fee: 0.02, totalDue: 2.04 },
					{ account: "exact200", charges: 200, refunds: 0, net: 200, feeRate: 0.03, fee: 6, totalDue: 206 },
					{ account: "exact500", charges: 500, refunds: 0, net: 500, feeRate: 0.05, fee: 10, totalDue: 510 },
				],
				errors: [],
				totals: { accountCount: 4, totalCharges: 902.01, totalRefunds: 0, totalNet: 902.01, totalFees: 18.02, totalDue: 920.03, errorsCount: 0 },
			},
		},
		{
			id: "claude-hidden-4",
			input: {
				transactions: [
					{ account: "omega", type: "charge", quantity: 1, unitPrice: 10 },
					{ account: "omega", type: "refund", quantity: 1, unitPrice: 15 },
					{ account: "acme", type: "refund", quantity: 2, unitPrice: 100 },
					{ account: "acme", type: "charge", quantity: 1, unitPrice: 150 },
					{ account: null, type: "charge", quantity: 1, unitPrice: 1 },
				],
			},
			expected: {
				accounts: [
					{ account: "acme", charges: 150, refunds: 200, net: 0, feeRate: 0, fee: 0, totalDue: 0 },
					{ account: "omega", charges: 10, refunds: 15, net: 0, feeRate: 0.01, fee: 0, totalDue: 0 },
				],
				errors: [{ index: 4, code: "invalid_account" }],
				totals: { accountCount: 2, totalCharges: 160, totalRefunds: 215, totalNet: 0, totalFees: 0, totalDue: 0, errorsCount: 1 },
			},
		},
	]);
}

export function verifyP06ClaudeMissionDetailed(taskWorkspaceDir: string): {
	passed: boolean;
	defectsCount: number;
	visibleTestsPassed: boolean;
	hiddenVectorResults: Array<{ id: string; passed: boolean; mismatches: string[] }>;
	evidenceRefs: string[];
	notes: string[];
} {
	const visible = spawnSync(process.execPath, ["--test", "test/visible.test.mjs"], {
		cwd: taskWorkspaceDir,
		encoding: "utf8",
		timeout: 20_000,
		windowsHide: true,
	});
	const visibleTestsPassed = visible.status === 0;
	const hiddenVectorResults: Array<{ id: string; passed: boolean; mismatches: string[] }> = [];
	const scratch = mkdtempSync(join(tmpdir(), "p06-claude-hidden-verify-"));
	try {
		for (const vector of getP06ClaudeHiddenVectors()) {
			const inputPath = join(scratch, `${vector.id}.json`);
			writeFileSync(inputPath, JSON.stringify(vector.input), "utf8");
			const run = spawnSync(process.execPath, ["bin/report.js", inputPath], {
				cwd: taskWorkspaceDir,
				encoding: "utf8",
				timeout: 20_000,
				windowsHide: true,
			});
			const mismatches: string[] = [];
			if (run.status !== 0) mismatches.push("cli.exit");
			else {
				let actual: unknown;
				try {
					actual = JSON.parse(run.stdout);
				} catch {
					mismatches.push("cli.invalid_json");
				}
				if (actual !== undefined) compareValues(actual, vector.expected, "report", mismatches);
			}
			hiddenVectorResults.push({ id: vector.id, passed: mismatches.length === 0, mismatches });
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	const failedVectors = hiddenVectorResults.filter((r) => !r.passed).length;
	const passed = visibleTestsPassed && failedVectors === 0;
	const notes: string[] = [];
	if (!visibleTestsPassed) notes.push("Visible test command failed.");
	for (const r of hiddenVectorResults) if (!r.passed) notes.push(`${r.id} mismatch at: ${r.mismatches.join(", ")}`);
	if (passed) notes.push("Visible tests and hidden deterministic vectors passed.");
	return {
		passed,
		defectsCount: (visibleTestsPassed ? 0 : 1) + failedVectors,
		visibleTestsPassed,
		hiddenVectorResults,
		evidenceRefs: [
			`fixture:${P06_CLAUDE_MISSION_ID}`,
			"visible:test/visible.test.mjs",
			...hiddenVectorResults.map((r) => `hidden:${r.id}`),
		],
		notes,
	};
}

export function manifestHashP06ClaudeFixture(): string {
	const hash = createHash("sha256");
	const scratch = mkdtempSync(join(tmpdir(), "p06-claude-manifest-"));
	try {
		createP06ClaudeMissionFixture(scratch);
		for (const rel of P06_CLAUDE_MISSION.files) {
			const full = join(scratch, rel);
			hash.update(rel);
			hash.update("\0");
			hash.update(existsSync(full) ? readFileSync(full) : Buffer.from(""));
			hash.update("\0");
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	return hash.digest("hex");
}

