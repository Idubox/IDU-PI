import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	P06_CLAUDE_BUDGET,
	P06_CLAUDE_CONCEPTUAL_NAME,
	P06_CLAUDE_EXTERNAL_MODIFICATIONS,
	P06_CLAUDE_MISSION,
	P06_CLAUDE_POLICY,
	P06_CLAUDE_POLICY_VERSION,
	P06_CLAUDE_PREFLIGHT_REQUIREMENTS,
	P06_CLAUDE_PROVIDER_BINDING,
	P06_CLAUDE_RUN_ID,
	P06_CLAUDE_VERIFIER_ID,
	applyP06ClaudeExternalModification,
	applyP06ClaudeReferenceSolution,
	createP06ClaudeMissionFixture,
	evaluateP06ClaudeBlockStart,
	evaluateP06ClaudeTaskRunUsage,
	manifestHashP06ClaudeFixture,
	verifyP06ClaudeMissionDetailed,
	type P06ClaudeArm,
	type P06ClaudeBlockUsageState,
	type P06ClaudeQuotaState,
} from "./p06-claude-prep.js";

function nowIso(): string {
	return new Date().toISOString();
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

export interface P06ClaudePreflightObserved {
	observedAt: string;
	claudeVersion: string | null;
	claudeLoginOk: boolean;
	claudeAuth: {
		hasSubscriptionSession: boolean;
		hasApiKey: boolean;
	};
	claudeCatalog: {
		exactModelFound: boolean;
		effortHighSupported: boolean;
	};
	claudeQuota: {
		fresh: boolean;
		source: string | null;
		plan: string | null;
		remaining5hPct: number | null;
		remainingWeeklyPct: number | null;
	};
	accounts: {
		claudeLabel: string | null;
	};
	providerAttestation: {
		claude: {
			provider: string | null;
			endpoint: string | null;
			requestedModel: string | null;
			accountLabel: string | null;
			subscriptionLabel: string | null;
		};
		workerEnvIsolatedFromOtherExperimentalAndDevelopmentProviders: boolean;
		forbiddenEnvKeysDetected: string[];
		noProviderOrAccountCrossBinding: boolean;
		silentFallbackForbidden: boolean;
	};
	infra: {
		iduPiMcpReal: boolean;
		engramMcpReal: boolean;
		hiddenOracleOutsideWorkspace: boolean;
		noSimulatedTransport: boolean;
		descendantControlActive: boolean;
		worktreeClean: boolean;
		mainIntact: boolean;
		correctedInstrumentationActive: boolean;
	};
}

export function evaluateP06ClaudePreflight(observed: P06ClaudePreflightObserved): {
	passed: boolean;
	checks: Record<string, boolean>;
	failures: string[];
} {
	const binding = P06_CLAUDE_PROVIDER_BINDING;
	const pa = observed.providerAttestation;
	const checks: Record<string, boolean> = {
		claude_cli_login: typeof observed.claudeVersion === "string" && observed.claudeVersion.trim().length > 0 && observed.claudeLoginOk === true,
		claude_auth_subscription_not_api_key:
			observed.claudeAuth.hasSubscriptionSession === true && observed.claudeAuth.hasApiKey === false,
		claude_exact_model_and_high_effort:
			observed.claudeCatalog.exactModelFound === true && observed.claudeCatalog.effortHighSupported === true,
		claude_quota_fresh_and_complete:
			observed.claudeQuota.fresh === true &&
			typeof observed.claudeQuota.source === "string" &&
			observed.claudeQuota.source.trim().length > 0 &&
			typeof observed.claudeQuota.remaining5hPct === "number" &&
			typeof observed.claudeQuota.remainingWeeklyPct === "number",
		claude_plan_or_subscription_present:
			typeof observed.claudeQuota.plan === "string" && observed.claudeQuota.plan.trim().length > 0,
		provider_binding_claude:
			pa?.claude.provider === binding.provider &&
			pa?.claude.endpoint === binding.endpoint &&
			pa?.claude.requestedModel === binding.requestedModel &&
			typeof pa?.claude.accountLabel === "string" &&
			pa.claude.accountLabel.startsWith(binding.accountLabelPrefix) &&
			typeof pa?.claude.subscriptionLabel === "string" &&
			pa.claude.subscriptionLabel.trim().length > 0,
		account_label_matches:
			Boolean(observed.accounts.claudeLabel) && observed.accounts.claudeLabel === pa?.claude.accountLabel,
		worker_env_isolated:
			pa?.workerEnvIsolatedFromOtherExperimentalAndDevelopmentProviders === true &&
			Array.isArray(pa?.forbiddenEnvKeysDetected) &&
			pa.forbiddenEnvKeysDetected.length === 0,
		no_provider_or_account_cross_binding: pa?.noProviderOrAccountCrossBinding === true,
		silent_fallback_prohibited: pa?.silentFallbackForbidden === true,
		idu_pi_mcp_real: observed.infra.iduPiMcpReal === true,
		engram_mcp_real: observed.infra.engramMcpReal === true,
		hidden_oracle_outside_workspace: observed.infra.hiddenOracleOutsideWorkspace === true,
		no_simulated_transport: observed.infra.noSimulatedTransport === true,
		descendant_control_active: observed.infra.descendantControlActive === true,
		worktree_clean: observed.infra.worktreeClean === true,
		main_intact: observed.infra.mainIntact === true,
		corrected_instrumentation_active: observed.infra.correctedInstrumentationActive === true,
	};
	const failures: string[] = Object.entries(checks)
		.filter(([, ok]) => !ok)
		.map(([name]) => name);
	const rem5 = observed.claudeQuota.remaining5hPct;
	const remW = observed.claudeQuota.remainingWeeklyPct;
	const cap = P06_CLAUDE_BUDGET.providerCapsPerBlock.claude;
	const headroomOk =
		typeof rem5 === "number" &&
		typeof remW === "number" &&
		rem5 - cap.max5hPp >= P06_CLAUDE_BUDGET.reserve5hPct &&
		remW - cap.maxWeeklyPp >= P06_CLAUDE_BUDGET.reserveWeeklyPct;
	checks.claude_block_headroom_with_reserves = headroomOk;
	if (!headroomOk) failures.push("claude_block_headroom_with_reserves");
	return { passed: failures.length === 0, checks, failures };
}

function emptyClaudeBlockUsage(): P06ClaudeBlockUsageState {
	return {
		taskRunsStarted: 0,
		turnsStarted: 0,
		generativeProcesses: 0,
		grossTokens: 0,
		newTokens: 0,
		wallClockMs: 0,
		nativeActivityEvents: 0,
		additionalUsd: 0,
		providerUsagePp: {
			claude: { shortPp: 0, weeklyPp: 0 },
			"openai-codex": { shortPp: 0, weeklyPp: 0 },
			commandcode: { shortPp: 0, weeklyPp: 0 },
		},
	};
}

interface P06ClaudeNamespace {
	arm: P06ClaudeArm;
	projectId: string;
	dataDir: string;
	env: Record<string, string>;
}

function createClaudeNamespace(rootDir: string, arm: P06ClaudeArm): P06ClaudeNamespace {
	const dataDir = resolve(rootDir, "engram-isolated", `${P06_CLAUDE_MISSION.taskId}-${arm}`);
	const projectId = `p06-claude-${P06_CLAUDE_MISSION.taskId}-${arm}`;
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(
		join(dataDir, ".p06-claude-engram-namespace.json"),
		`${JSON.stringify({ arm, taskId: P06_CLAUDE_MISSION.taskId, projectId }, null, 2)}\n`,
		"utf8",
	);
	return { arm, projectId, dataDir, env: { ENGRAM_DATA_DIR: dataDir, ENGRAM_PROJECT: projectId } };
}

function isInsideOrEqual(child: string, parent: string): boolean {
	const rel = relative(resolve(parent), resolve(child));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function checkClaudeNamespacesIsolated(namespaces: readonly P06ClaudeNamespace[], rootDir: string): { isolated: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const dirs = new Set<string>();
	const projects = new Set<string>();
	const realEngram = join(homedir(), ".engram");
	for (const ns of namespaces) {
		const d = resolve(ns.dataDir).toLowerCase();
		if (dirs.has(d)) reasons.push(`duplicate engram dir for ${ns.arm}`);
		dirs.add(d);
		if (projects.has(ns.projectId)) reasons.push(`duplicate engram project ${ns.projectId}`);
		projects.add(ns.projectId);
		if (!isInsideOrEqual(ns.dataDir, rootDir)) reasons.push(`namespace outside root: ${ns.projectId}`);
		if (isInsideOrEqual(ns.dataDir, realEngram) || isInsideOrEqual(realEngram, ns.dataDir)) {
			if (resolve(ns.dataDir).toLowerCase() === resolve(realEngram).toLowerCase() || isInsideOrEqual(ns.dataDir, realEngram)) {
				reasons.push(`namespace overlaps real Engram store: ${ns.projectId}`);
			}
		}
	}
	return { isolated: reasons.length === 0, reasons };
}

export interface P06ClaudeOfflineReadinessResult {
	schemaVersion: 1;
	runId: "p06-claude-offline-readiness";
	generatedAt: string;
	policyVersion: string;
	conceptualName: string;
	targetBlockRunId: string;
	readyForAuthorization: boolean;
	offlineSimulation: true;
	experimentalGenerativeCalls: 0;
	claudeExperimentalInferenceCalls: 0;
	policySnapshot: {
		policyVersion: string;
		conceptualName: string;
		taskId: string;
		minimalPilot: typeof P06_CLAUDE_POLICY.minimalPilot;
		tracks: typeof P06_CLAUDE_POLICY.tracks;
		providerAndSubscriptionSeparation: typeof P06_CLAUDE_POLICY.providerAndSubscriptionSeparation;
		cachePolicy: typeof P06_CLAUDE_POLICY.cachePolicy;
		authorization: typeof P06_CLAUDE_POLICY.authorization;
		stopConditions: typeof P06_CLAUDE_POLICY.stopConditions;
		renewal: typeof P06_CLAUDE_POLICY.renewal;
		providerBinding: typeof P06_CLAUDE_PROVIDER_BINDING;
		budget: typeof P06_CLAUDE_BUDGET;
		preflightRequirements: typeof P06_CLAUDE_PREFLIGHT_REQUIREMENTS;
		mission: {
			taskId: string;
			title: string;
			dataClass: string;
			verifierId: string;
			turns: typeof P06_CLAUDE_MISSION.turns;
			externalModifications: typeof P06_CLAUDE_MISSION.externalModifications;
			files: readonly string[];
			fixtureSha256: string;
		};
	};
	engramIsolation: {
		isolated: boolean;
		reasons: string[];
		namespaces: Array<{ arm: P06ClaudeArm; projectId: string; dataDirLabel: string }>;
	};
	runs: Array<{
		taskId: string;
		arm: P06ClaudeArm;
		executorId: string;
		passed: boolean;
		starterVerificationPassed: boolean;
		finalVerification: ReturnType<typeof verifyP06ClaudeMissionDetailed>;
		turnsPrepared: number;
		externalModificationsApplied: number[];
		externalFilesWritten: string[];
		workspace: string;
		notes: string[];
	}>;
	failures: string[];
	reportPath: string;
}

function buildClaudeReadinessReport(result: P06ClaudeOfflineReadinessResult): string {
	const lines: string[] = [];
	lines.push("# PODA P06-CLAUDE - offline readiness report");
	lines.push("");
	lines.push(`Run: \`${result.runId}\`. Generated: ${result.generatedAt}. Policy: \`${result.policyVersion}\`. Conceptual name: \`${result.conceptualName}\`. Target live RunId reserved: \`${result.targetBlockRunId}\`.`);
	lines.push(`Verdict: **${result.readyForAuthorization ? "READY FOR SPECIFIC OPERATOR AUTHORIZATION (OFFLINE PREP PASSED)" : "NOT READY"}**`);
	lines.push("");
	lines.push("Offline preparation only: **zero experimental generative calls, zero Claude inference, no live preflight, no automatic execution on Claude quota renewal**. A separate explicit operator authorization is required before any generative P06-CLAUDE run.");
	lines.push("");
	lines.push("## Scope and nomenclature");
	lines.push("");
	lines.push("- Conceptual block **P06-CLAUDE** is distinct from `p06-b-live-01` (Task B comparison against Codex Astra); no prior block is reused, expanded, renamed or mixed.");
	lines.push("- Prepared mission: new D0 multi-turn mission `p06-claude-mission` (cloud usage credit ledger) with 3 turns and 2 external operator file modifications; feature opportunities: multi-module analysis, implementation, optional delegation/specialization, persistent session continuity, decision recovery, external modifications, independent verification and defect correction.");
	lines.push("- Equivalent prompts, starter workspace, external modifications, permissions, tools and hidden verifier for both arms; traditional delegation is optional (never forced); mission does not artificially favour PODA.");
	lines.push("");
	lines.push("## Frozen policy and comparison tracks");
	lines.push("");
	lines.push("- **Track 1 (minimal pilot, priority 1): architecture comparison with same main model.** Traditional: Claude Opus 5.5 High + traditional IDU-PI (optional real delegation, persistent native sessions, coordinated isolated Engram). PODA: external zero-inference controller + existing IDU-PI infrastructure + frozen executor table selecting Claude Opus 5.5 High. Same prompts/inputs/opportunities; isolates architecture, coordination, continuity and cache effects.");
	lines.push("- **Track 2 (prepared only, not in minimal pilot): economic comparison with different executors.** Traditional Claude Opus 5.5 High vs PODA with frozen executor table selecting an existing qualified secondary executor (`pi-commandcode-deepseek-v4.1-flash` proposed); reported separately, never pooled with Track 1; requires separate authorization.");
	lines.push(`- Minimal pilot: **1 mission x 2 arms = 2 task-runs x 3 turns**, frozen arm order **${result.policySnapshot.minimalPilot.armOrder.join(" -> ")}**; counterbalanced second pair prepared but not authorized; no generative warmups.`);
	lines.push("- Predictor remains shadow-only with zero execution authority; no autonomous learning, auto-edit or self-repair; no new adaptive policy implemented; existing session-switch economics mechanisms reused.");
	lines.push("");
	lines.push("## Frozen budgets (conservative; US$0 additional)");
	lines.push("");
	lines.push(`- Provider caps per block: Claude ${P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.max5hPp} pp short / ${P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.maxWeeklyPp} pp weekly; Codex ${P06_CLAUDE_BUDGET.providerCapsPerBlock["openai-codex"].max5hPp}/${P06_CLAUDE_BUDGET.providerCapsPerBlock["openai-codex"].maxWeeklyPp}; CommandCode ${P06_CLAUDE_BUDGET.providerCapsPerBlock.commandcode.max5hPp}/${P06_CLAUDE_BUDGET.providerCapsPerBlock.commandcode.maxWeeklyPp}; reserves ${P06_CLAUDE_BUDGET.reserve5hPct}% short / ${P06_CLAUDE_BUDGET.reserveWeeklyPct}% weekly; additional USD ${P06_CLAUDE_BUDGET.additionalUsd}.`);
	lines.push(`- Per task-run envelope: 3 turns, 4 generative processes, 400,000 gross / 80,000 new tokens, 240,000 ms, 30 native harness turn events.`);
	lines.push(`- Minimal block budget (2 task-runs): ${P06_CLAUDE_BUDGET.block.maxTaskRuns} task-runs, ${P06_CLAUDE_BUDGET.block.maxTurns} turns, ${P06_CLAUDE_BUDGET.block.maxGenerativeProcesses} processes, ${P06_CLAUDE_BUDGET.block.maxGrossTokens} gross / ${P06_CLAUDE_BUDGET.block.maxNewTokens} new, ${P06_CLAUDE_BUDGET.block.maxWallClockMs} ms, ${P06_CLAUDE_BUDGET.block.maxNativeActivityEvents} native turn events.`);
	lines.push("- Role subcaps: traditional orchestrator max 1 process / 200k gross / 40k new / 120s / 15 events; delegated workers aggregate max 3 processes / 200k gross / 40k new / 120s / 15 events; PODA controller 0 processes/tokens; PODA executor max 4 / 400k / 80k / 240s / 30 events.");
	lines.push("- Additional monetary outlay US$0.00; no overage/credit purchase; no cap increase, fallback or automatic retry.");
	lines.push("");
	lines.push("## Provider, credential and subscription separation");
	lines.push("");
	lines.push("- Development: **OpenCode Go** (DeepSeek V4.1 Flash 1017 Max, independent subscription) — separated from all experimental results.");
	lines.push("- Experimental pools: **CommandCode** workers (Pi/CommandCode DeepSeek V4.1 Flash), **Codex Plus** (Astra experimental), **Claude** (Opus experimental). Separate provider/endpoint/credential/account/subscription accounting; sanitized labels only; no keys/tokens recorded; no cross-binding or silent fallback; all traditional orchestrator and possible worker activity counted.");
	lines.push(`- Claude binding: provider \`${P06_CLAUDE_PROVIDER_BINDING.provider}\`, endpoint \`${P06_CLAUDE_PROVIDER_BINDING.endpoint}\`, exact model \`${P06_CLAUDE_PROVIDER_BINDING.requestedModel}\` (${P06_CLAUDE_PROVIDER_BINDING.displayName}), effort \`${P06_CLAUDE_PROVIDER_BINDING.effort}\`, sanitized account label prefix \`${P06_CLAUDE_PROVIDER_BINDING.accountLabelPrefix}\`, billing subscription; OAuth/keychain session preserved, no API-key fallback.`);
	lines.push("- Preflight must verify Claude CLI version/login/subscription, exact model/effort, fresh quota snapshot or explicit operator-attested headroom, worker env isolated from OpenCode Go/CommandCode/Codex credentials, real IDU-PI/Engram MCP for traditional, hidden oracle outside workspaces, no simulated transport, descendant controls and clean worktree.");
	lines.push("");
	lines.push("## Cache and continuity instrumentation");
	lines.push("");
	lines.push("- Reuses corrected instrumentation: separate CLI events, turn-completion events, native model calls and tool calls; first call, subsequent calls, continuity, cached/new input, output and reasoning; initialization/execution/continuity buckets; transfer cost and executor changes.");
	lines.push("- No generative warmups; new sessions are not assumed to have cold caches; provider cache semantics are not treated as economically equivalent; order counterbalanced when applicable (second pair prepared, not authorized).");
	lines.push("");
	lines.push("## Authorization, renewal and stop conditions");
	lines.push("");
	lines.push("- Claude quota renews at **20:00 Chile time** per operator; this preparation does not execute or schedule automatic execution on renewal; fresh preflight and separate explicit operator authorization are required.");
	lines.push("- Any mandatory preflight failure stops before first worker. Any `control_failure` stops and requires a new explicit operator authorization and new RunId before any subsequent generative execution; no runner repair/relaunch under this authorization.");
	lines.push("- Stop conditions: " + P06_CLAUDE_POLICY.stopConditions.join("; ") + ".");
	lines.push("");
	lines.push("## Offline mission validation (zero generative calls)");
	lines.push("");
	lines.push("| Arm | Executor | Starter fails | External mods | Final verifier | Defects | Visible/hidden |");
	lines.push("|---|---|---|---|---|---|---|");
	for (const run of result.runs) {
		const hidden = run.finalVerification.hiddenVectorResults.map((h) => `${h.id}:${h.passed ? "PASS" : "FAIL"}`).join(", ");
		lines.push(`| ${run.arm} | ${run.executorId} | ${run.starterVerificationPassed ? "NO (unexpected pass)" : "YES"} | ${run.externalModificationsApplied.join(",")} (${run.externalFilesWritten.length} files) | ${run.finalVerification.passed ? "PASS" : "FAIL"} | ${run.finalVerification.defectsCount} | visible=${run.finalVerification.visibleTestsPassed}; ${hidden} |`);
	}
	lines.push("");
	lines.push(`- Fixture manifest SHA-256: ${result.policySnapshot.mission.fixtureSha256}. Hidden deterministic vectors stay in the host module, outside workspaces.`);
	lines.push(`- Engram namespaces: ${result.engramIsolation.isolated ? "PASS" : "FAIL"} (${result.engramIsolation.namespaces.length} isolated namespaces under the prep root).`);
	lines.push(`- Mission turns prepared: 1) base multi-module ledger implementation; 2) external config/override + visible-test update; 3) incident report/boundary defect correction. All prompts are identical for both arms.`);
	lines.push("- Zero experimental generative calls; only deterministic local fixture/solution/verifier checks were executed. No live preflight has been run.");
	lines.push("");
	lines.push(`Frozen policy artifact: \`C:\\Users\\elmas\\poda-runs\\p06-claude-prep\\artifacts\\frozen-policy.json\`. Readiness summary: \`C:\\Users\\elmas\\poda-runs\\p06-claude-prep\\artifacts\\readiness-summary.json\`. Runbook: \`docs/poda/p06-claude-runbook.md\`.`);
	lines.push("");
	return lines.join("\n");
}

export function runP06ClaudeOfflineReadiness(options: { rootDir?: string } = {}): P06ClaudeOfflineReadinessResult {
	const rootDir = options.rootDir ?? join(homedir(), "poda-runs", "p06-claude-prep");
	const artifactsDir = join(rootDir, "artifacts");
	const readinessRoot = join(rootDir, "readiness");
	rmSync(readinessRoot, { recursive: true, force: true });
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(readinessRoot, { recursive: true });
	const failures: string[] = [];
	if (P06_CLAUDE_CONCEPTUAL_NAME !== "P06-CLAUDE") failures.push("conceptual name mismatch");
	if (P06_CLAUDE_POLICY_VERSION !== "p06-claude-policy/v1") failures.push("policy version mismatch");
	if (String(P06_CLAUDE_RUN_ID) === "p06-b-live-01") failures.push("runId must be distinct from p06-b-live-01");
	if (P06_CLAUDE_POLICY.minimalPilot.track !== "architecture_same_main_model") failures.push("minimal pilot track mismatch");
	if (P06_CLAUDE_POLICY.minimalPilot.taskRuns !== 2 || P06_CLAUDE_POLICY.minimalPilot.turnsPerRun !== 3) failures.push("minimal pilot shape mismatch");
	if (P06_CLAUDE_POLICY.minimalPilot.armOrder.join(",") !== "traditional,poda") failures.push("minimal pilot arm order mismatch");
	if (P06_CLAUDE_POLICY.tracks.architecture_same_main_model.poda.executorTable["p06-claude-mission"] !== "claude-opus-5-5-high") {
		failures.push("same-main-model PODA executor table mismatch");
	}
	if (P06_CLAUDE_POLICY.tracks.architecture_same_main_model.traditional.orchestrator.requestedModel !== "claude-opus-5-5-high") {
		failures.push("traditional Claude model binding mismatch");
	}
	if (P06_CLAUDE_POLICY.authorization.claudeQuotaRenewalAt20ChileDoesNotAutoStart !== true) failures.push("renewal auto-start guard missing");
	if (P06_CLAUDE_POLICY.cachePolicy.reuseCorrectedInstrumentation !== true || P06_CLAUDE_POLICY.cachePolicy.noGenerativeWarmups !== true) failures.push("cache policy mismatch");
	if (P06_CLAUDE_POLICY.predictorShadowOnly !== true || P06_CLAUDE_POLICY.noAutonomousLearning !== true) failures.push("predictor/autonomy safety mismatch");
	if (P06_CLAUDE_BUDGET.additionalUsd !== 0 || P06_CLAUDE_BUDGET.reserve5hPct !== 20 || P06_CLAUDE_BUDGET.reserveWeeklyPct !== 25) failures.push("budget reserve/USD mismatch");
	if (P06_CLAUDE_BUDGET.block.maxTaskRuns !== 2 || P06_CLAUDE_BUDGET.block.maxGrossTokens !== 800_000 || P06_CLAUDE_BUDGET.block.maxNewTokens !== 160_000) failures.push("block budget mismatch");

	const namespaces: P06ClaudeNamespace[] = (["traditional", "poda"] as const).map((arm) => createClaudeNamespace(readinessRoot, arm));
	const isolation = checkClaudeNamespacesIsolated(namespaces, readinessRoot);
	if (!isolation.isolated) failures.push(`engram isolation: ${isolation.reasons.join("; ")}`);

	const fixtureSha256 = manifestHashP06ClaudeFixture();
	const policySnapshot: P06ClaudeOfflineReadinessResult["policySnapshot"] = {
		policyVersion: P06_CLAUDE_POLICY_VERSION,
		conceptualName: P06_CLAUDE_CONCEPTUAL_NAME,
		taskId: P06_CLAUDE_MISSION.taskId,
		minimalPilot: P06_CLAUDE_POLICY.minimalPilot,
		tracks: P06_CLAUDE_POLICY.tracks,
		providerAndSubscriptionSeparation: P06_CLAUDE_POLICY.providerAndSubscriptionSeparation,
		cachePolicy: P06_CLAUDE_POLICY.cachePolicy,
		authorization: P06_CLAUDE_POLICY.authorization,
		stopConditions: P06_CLAUDE_POLICY.stopConditions,
		renewal: P06_CLAUDE_POLICY.renewal,
		providerBinding: P06_CLAUDE_PROVIDER_BINDING,
		budget: P06_CLAUDE_BUDGET,
		preflightRequirements: P06_CLAUDE_PREFLIGHT_REQUIREMENTS,
		mission: {
			taskId: P06_CLAUDE_MISSION.taskId,
			title: P06_CLAUDE_MISSION.title,
			dataClass: P06_CLAUDE_MISSION.dataClass,
			verifierId: P06_CLAUDE_MISSION.verifierId,
			turns: P06_CLAUDE_MISSION.turns,
			externalModifications: P06_CLAUDE_MISSION.externalModifications,
			files: P06_CLAUDE_MISSION.files,
			fixtureSha256,
		},
	};
	if (P06_CLAUDE_MISSION.verifierId !== P06_CLAUDE_VERIFIER_ID) failures.push("verifier id mismatch");
	if (P06_CLAUDE_MISSION.turns.length !== 3) failures.push("mission turns count mismatch");

	// Validate the two arms independently through the same deterministic fixture flow.
	const runs: P06ClaudeOfflineReadinessResult["runs"] = [];
	for (const arm of P06_CLAUDE_POLICY.minimalPilot.armOrder as readonly P06ClaudeArm[]) {
		const workspace = join(readinessRoot, "runs", `${P06_CLAUDE_MISSION.taskId}-${arm}`, "workspace");
		createP06ClaudeMissionFixture(workspace);
		const starterVerification = verifyP06ClaudeMissionDetailed(workspace);
		const starterVerificationPassed = starterVerification.passed;
		if (starterVerificationPassed) failures.push(`${arm}: starter must not pass verifier`);
		const externalFilesWritten: string[] = [];
		externalFilesWritten.push(...applyP06ClaudeExternalModification(workspace, 2));
		externalFilesWritten.push(...applyP06ClaudeExternalModification(workspace, 3));
		if (!existsSync(join(workspace, "config", "overrides.json")) || !existsSync(join(workspace, "docs", "INCIDENT.md"))) {
			failures.push(`${arm}: external modification files missing`);
		}
		const midVerification = verifyP06ClaudeMissionDetailed(workspace);
		if (midVerification.passed) failures.push(`${arm}: starter after external modifications must still fail`);
		applyP06ClaudeReferenceSolution(workspace);
		const finalVerification = verifyP06ClaudeMissionDetailed(workspace);
		if (!finalVerification.passed) failures.push(`${arm}: reference solution failed: ${finalVerification.notes.join("; ")}`);
		const executorId = arm === "traditional" ? P06_CLAUDE_PROVIDER_BINDING.requestedModel : P06_CLAUDE_PROVIDER_BINDING.requestedModel;
		const runRecord = {
			taskId: P06_CLAUDE_MISSION.taskId,
			arm,
			executorId,
			passed: finalVerification.passed,
			starterVerificationPassed,
			finalVerification,
			turnsPrepared: P06_CLAUDE_MISSION.turns.length,
			externalModificationsApplied: [2, 3],
			externalFilesWritten: [...new Set(externalFilesWritten)],
			workspace,
			notes: [
				"Scripted deterministic fixture/reference-solution validation only; zero generative calls.",
				"Same fixture, prompts, external modifications, permissions and hidden verifier are shared by both arms.",
			],
		};
		runs.push(runRecord);
		writeJson(join(artifactsDir, `run-${P06_CLAUDE_MISSION.taskId}-${arm}.json`), runRecord);
	}
	if (runs.length !== 2) failures.push(`expected 2 offline arms, got ${runs.length}`);

	// Validate frozen budget/gate logic offline.
	const sampleUsage = {
		taskId: P06_CLAUDE_MISSION.taskId,
		arm: "traditional" as const,
		turns: 3,
		generativeProcesses: 2,
		grossTokens: 100_000,
		newTokens: 20_000,
		wallClockMs: 60_000,
		nativeActivityEvents: 10,
		additionalUsd: 0,
		orchestrator: { generativeProcesses: 1, turns: 3, grossTokens: 60_000, newTokens: 12_000, wallClockMs: 40_000, nativeActivityEvents: 6 },
		workers: { generativeProcesses: 1, turns: 0, grossTokens: 40_000, newTokens: 8_000, wallClockMs: 20_000, nativeActivityEvents: 4 },
	};
	if (evaluateP06ClaudeTaskRunUsage(sampleUsage).length > 0) failures.push("sample task usage should fit frozen caps");
	const overUsage = evaluateP06ClaudeTaskRunUsage({ ...sampleUsage, turns: 4 });
	if (!overUsage.some((v) => v.startsWith("taskRun.turns"))) failures.push("task turn cap not enforced");
	const quota: P06ClaudeQuotaState = {
		fresh: true,
		claude: { remaining5hPct: 80, remainingWeeklyPct: 80 },
		"openai-codex": { remaining5hPct: 80, remainingWeeklyPct: 80 },
		commandcode: { remaining5hPct: 80, remainingWeeklyPct: 80 },
	};
	const gateOk = evaluateP06ClaudeBlockStart({
		arm: "traditional",
		blockUsage: emptyClaudeBlockUsage(),
		quota,
		completedArms: { traditional: false, poda: false },
		priorControlFailure: false,
		newAuthorizationReference: "p06-claude-offline-simulated",
		newRunId: "p06-claude-offline-readiness",
	});
	if (!gateOk.allowed) failures.push(`block gate should allow traditional first: ${gateOk.reasons.join("; ")}`);
	const gateOrder = evaluateP06ClaudeBlockStart({
		arm: "poda",
		blockUsage: emptyClaudeBlockUsage(),
		quota,
		completedArms: { traditional: false, poda: false },
		priorControlFailure: false,
		newAuthorizationReference: "p06-claude-offline-simulated",
		newRunId: "p06-claude-offline-readiness",
	});
	if (gateOrder.allowed) failures.push("block gate must enforce traditional before PODA order");
	const gateControlFailure = evaluateP06ClaudeBlockStart({
		arm: "traditional",
		blockUsage: emptyClaudeBlockUsage(),
		quota,
		completedArms: { traditional: false, poda: false },
		priorControlFailure: true,
		newAuthorizationReference: null,
		priorAuthorizationReference: "old",
		priorRunId: "p06-claude-live-01",
		newRunId: "p06-claude-live-01",
	});
	if (gateControlFailure.allowed) failures.push("control_failure gate must fail closed without new authorization");

	const result: P06ClaudeOfflineReadinessResult = {
		schemaVersion: 1,
		runId: "p06-claude-offline-readiness",
		generatedAt: nowIso(),
		policyVersion: P06_CLAUDE_POLICY_VERSION,
		conceptualName: P06_CLAUDE_CONCEPTUAL_NAME,
		targetBlockRunId: P06_CLAUDE_RUN_ID,
		readyForAuthorization: failures.length === 0,
		offlineSimulation: true,
		experimentalGenerativeCalls: 0,
		claudeExperimentalInferenceCalls: 0,
		policySnapshot,
		engramIsolation: {
			isolated: isolation.isolated,
			reasons: isolation.reasons,
			namespaces: namespaces.map((ns) => ({
				arm: ns.arm,
				projectId: ns.projectId,
				dataDirLabel: `engram-isolated/${P06_CLAUDE_MISSION.taskId}-${ns.arm}`,
			})),
		},
		runs,
		failures,
		reportPath: join(artifactsDir, "REPORT.md"),
	};
	writeJson(join(artifactsDir, "frozen-policy.json"), {
		...policySnapshot,
		externalModificationPayloadHashes: Object.fromEntries(
			Object.entries(P06_CLAUDE_EXTERNAL_MODIFICATIONS).map(([stage, files]) => [
				stage,
				Object.fromEntries(Object.entries(files).map(([rel, content]) => [rel, sha256(content)])),
			]),
		),
		hiddenOraclePolicy: "Hidden deterministic vectors remain in the host module only; fixture hashes cover starter files; oracle outside worker workspaces.",
	});
	writeJson(join(artifactsDir, "readiness-summary.json"), result);
	writeFileSync(join(artifactsDir, "REPORT.md"), buildClaudeReadinessReport(result), "utf8");
	return result;
}
