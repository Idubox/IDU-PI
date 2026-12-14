import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	P06_CLAUDE_BUDGET,
	P06_CLAUDE_CONCEPTUAL_NAME,
	P06_CLAUDE_EXTERNAL_MODIFICATIONS,
	P06_CLAUDE_HISTORICAL_POLICY_VERSIONS,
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
import { runP06ClaudeOfflineIntegration, type P06ClaudeOfflineIntegrationResult } from "./p06-claude-integration.js";
import {
	runP06ClaudeVerifierIsolationNegativeCheck,
	verifyP06ClaudeArmIsolation,
	verifyP06ClaudeCredentialIsolationNegativeCheck,
	type P06ClaudeVerifierNegativeCheck,
} from "./p06-claude-isolation.js";
import { P06_MODEL_REVISION_OBSERVATIONS } from "./p06-model-revisions.js";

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
		requestedAliasFound: boolean;
		effortHighSupported: boolean;
	};
	claudeEffectiveRuntime: {
		modelId: string | null;
		effort: string | null;
		observedAt: string | null;
		evidenceRef: string | null;
	};
	claudeQuota: {
		fresh: boolean;
		source: string | null;
		sourceVerifiedNonGenerative: boolean;
		capturedAt: string | null;
		boundRunId: string | null;
		accountLabel: string | null;
		subscriptionLabel: string | null;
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
	const eff = observed.claudeEffectiveRuntime;
	const q = observed.claudeQuota;
	const checks: Record<string, boolean> = {
		claude_cli_login: typeof observed.claudeVersion === "string" && observed.claudeVersion.trim().length > 0 && observed.claudeLoginOk === true,
		claude_auth_subscription_not_api_key: observed.claudeAuth.hasSubscriptionSession === true && observed.claudeAuth.hasApiKey === false,
		claude_requested_alias_and_high_effort:
			observed.claudeCatalog.requestedAliasFound === true && observed.claudeCatalog.effortHighSupported === true,
		claude_effective_runtime_model_and_effort_observed:
			typeof eff?.modelId === "string" &&
			eff.modelId.trim() === binding.requestedModel &&
			typeof eff.effort === "string" &&
			eff.effort.trim() === binding.effort &&
			typeof eff.observedAt === "string" &&
			Number.isFinite(Date.parse(eff.observedAt)) &&
			typeof eff.evidenceRef === "string" &&
			eff.evidenceRef.trim().length > 0,
		claude_quota_fresh_complete_and_non_generative: (() => {
			if (q.fresh !== true || q.sourceVerifiedNonGenerative !== true) return false;
			if (typeof q.source !== "string" || !q.source.trim()) return false;
			if (typeof q.capturedAt !== "string" || !Number.isFinite(Date.parse(q.capturedAt))) return false;
			const ageMs = Date.parse(observed.observedAt) - Date.parse(q.capturedAt);
			if (!Number.isFinite(ageMs) || ageMs > 30_000 || ageMs < -5_000) return false;
			if (q.boundRunId !== P06_CLAUDE_RUN_ID) return false;
			if (typeof q.accountLabel !== "string" || !q.accountLabel.startsWith(binding.accountLabelPrefix)) return false;
			if (typeof q.subscriptionLabel !== "string" || !q.subscriptionLabel.trim()) return false;
			return typeof q.remaining5hPct === "number" && typeof q.remainingWeeklyPct === "number";
		})(),
		claude_plan_or_subscription_present: typeof q.plan === "string" && q.plan.trim().length > 0,
		provider_binding_claude:
			pa?.claude.provider === binding.provider &&
			pa?.claude.endpoint === binding.endpoint &&
			pa?.claude.requestedModel === binding.requestedModel &&
			typeof pa?.claude.accountLabel === "string" &&
			pa.claude.accountLabel.startsWith(binding.accountLabelPrefix) &&
			typeof pa?.claude.subscriptionLabel === "string" &&
			pa.claude.subscriptionLabel.trim().length > 0,
		account_label_matches: Boolean(observed.accounts.claudeLabel) && observed.accounts.claudeLabel === pa?.claude.accountLabel,
		account_and_subscription_match_quota:
			q.accountLabel === pa?.claude.accountLabel && q.subscriptionLabel === pa?.claude.subscriptionLabel,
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
	const cap = P06_CLAUDE_BUDGET.providerCapsPerBlock.claude;
	const headroomOk =
		typeof q.remaining5hPct === "number" &&
		typeof q.remainingWeeklyPct === "number" &&
		q.remaining5hPct - cap.max5hPp >= P06_CLAUDE_BUDGET.reserve5hPct &&
		q.remainingWeeklyPct - cap.maxWeeklyPp >= P06_CLAUDE_BUDGET.reserveWeeklyPct;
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

export interface P06ClaudeReadinessResultV2 {
	schemaVersion: 2;
	runId: "p06-claude-offline-readiness-v2";
	generatedAt: string;
	policyVersion: string;
	historicalPolicyVersions: readonly string[];
	conceptualName: string;
	targetBlockRunId: string;
	fixtureReady: boolean;
	offlineIntegrationReady: boolean;
	liveExecutionReady: false;
	liveAuthorized: false;
	readyForAuthorization: false;
	authorizationBlockers: string[];
	offlineSimulation: true;
	experimentalGenerativeCalls: 0;
	claudeExperimentalInferenceCalls: 0;
	failures: string[];
	policySnapshot: Record<string, unknown>;
	missionChecks: {
		fixtureSha256: string;
		runs: Array<{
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
	};
	engramIsolation: {
		isolated: boolean;
		reasons: string[];
		namespaces: Array<{ arm: P06ClaudeArm; projectId: string; dataDirLabel: string }>;
		scopeNote: string;
	};
	offlineIntegration: P06ClaudeOfflineIntegrationResult;
	isolationNegativeChecks: {
		verifierSandbox: P06ClaudeVerifierNegativeCheck;
		credentialEnv: ReturnType<typeof verifyP06ClaudeCredentialIsolationNegativeCheck>;
		armAndEngramNamespaceGuard: { isolated: boolean; reasons: string[] };
		scopeNote: string;
	};
	quotaSourceStatus: {
		verifiedLiveNonGenerativeSourceConfigured: false;
		status: string;
		prohibitedProbe: string;
		liveExecutionBlocked: true;
		limitations: string[];
	};
	modelRevisionObservations: typeof P06_MODEL_REVISION_OBSERVATIONS;
	auditRecovery: {
		auditVerdict: "BLOCKED";
		auditedCommit: "45f8704";
		engramObservationId: 8406;
		iduDecideId: 1323;
		criticalBlockers: string[];
	};
	reportPath: string;
}

function buildClaudeReadinessReport(result: P06ClaudeReadinessResultV2): string {
	const lines: string[] = [];
	lines.push("# PODA P06-CLAUDE v2 - offline readiness and LIVE blocker report");
	lines.push("");
	lines.push(`Generated: ${result.generatedAt}. Policy: \`${result.policyVersion}\` (historical \`${result.historicalPolicyVersions.join(", ")}\` preserved). Target live RunId reserved: \`${result.targetBlockRunId}\`.`);
	lines.push("");
	lines.push("## Verdict");
	lines.push("");
	lines.push(`- fixtureReady: **${result.fixtureReady}**`);
	lines.push(`- offlineIntegrationReady: **${result.offlineIntegrationReady}**`);
	lines.push(`- liveExecutionReady: **${result.liveExecutionReady}**`);
	lines.push(`- liveAuthorized: **${result.liveAuthorized}**`);
	lines.push("- **Updated verdict: BLOCKED for P06-CLAUDE-LIVE.** Offline corrections and simulated integration are prepared, but C4 remains unresolved (no verified non-generative live Claude quota source), C2 live runtime identity remains unobserved, and C5 live agent-process OS-level isolation is not active.");
	lines.push("");
	lines.push("Zero experimental generative calls, zero Claude inference, no live preflight, no automatic execution on Claude quota renewal (20:00 Chile).");
	lines.push("");
	lines.push("## C1-C6 blocker matrix (v2)");
	lines.push("");
	lines.push("| Blocker | v2 status | Evidence | Remaining LIVE condition |");
	lines.push("|---|---|---|---|");
	lines.push("| C1 Budget equity | Resolved offline | Shared fungible per-arm caps: 400,000 gross / 80,000 new / 240,000 ms / 30 events / 4 processes / 3 turns. Role records are mandatory and reconcile to totals, with no orchestrator/worker subcaps. | None for policy; live run still requires authorization. |");
	lines.push("| C2 Claude integration | Offline route connected; live identity unverified | `claude` added to `SupportedRealStockHarness`, driver/capsule/args/stream usage/session UUID; deterministic transport passes 3 turns. Requested alias `claude-opus-5-5-high` + `--effort high` are declarations; effective runtime model/effort/OAuth endpoint require fresh live preflight evidence. | Fresh observed effective model ID, effort, endpoint, OAuth/subscription binding; no API-key fallback. |");
	lines.push("| C3 Multi-turn integration | Resolved offline simulation; real continuity unproven | Both arms execute 3 turns with simulated persistent native session IDs, external modifications, decision recovery, optional traditional delegation, independent verification and complete accounting. | Live transport and real native session continuity must be observed; simulation is not proof. |");
	lines.push("| C4 Quotas | **UNRESOLVED -> LIVE BLOCKED** | External disk-IPC reader/responder reuses control-plane transport, requires verified non-generative source attestation and bindings to run/arm/turn/account/subscription, and supports pre/post gates with preventive vs reactive distinction. No verified live non-generative source is configured; `claude -p \"/usage\"` is forbidden. | Provide/verify a non-generative live quota source and prove before/during/after supervision. |");
	lines.push("| C5 Isolation | Partially resolved; live agent OS isolation residual | Negative checks prove credential env purge, namespace overlap rejection, and Node permission confinement for verifier child code (oracle read denied, outside write denied, child process denied). Live Claude CLI remains same-user without OS sandbox/AppContainer. | OS-level confinement/allowlist or documented accepted containment for live agent process; MCP/Engram real negative verification. |");
	lines.push("| C6 Claude instrumentation | Resolved offline accounting | Claude stream-json instrumentation records CLI/result events, distinct assistant message IDs, tool uses, additive cache tokens, first/subsequent/continuity phases, OS vs generative processes, sessions and verification counts; missing/inconsistent mandatory records rejected. | Live telemetry calibration and effective account/quota telemetry binding. |");
	lines.push("");
	lines.push("## Budget v2");
	lines.push("");
	lines.push(`- Per arm (shared fungible): ${P06_CLAUDE_BUDGET.taskRun.maxTurns} turns, ${P06_CLAUDE_BUDGET.taskRun.maxGenerativeProcesses} generative processes, ${P06_CLAUDE_BUDGET.taskRun.maxGrossTokens} gross / ${P06_CLAUDE_BUDGET.taskRun.maxNewTokens} new tokens, ${P06_CLAUDE_BUDGET.taskRun.maxWallClockMs} ms, ${P06_CLAUDE_BUDGET.taskRun.maxNativeActivityEvents} native turn events.`);
	lines.push(`- Minimal block: ${P06_CLAUDE_BUDGET.block.maxTaskRuns} task-runs, ${P06_CLAUDE_BUDGET.block.maxTurns} turns, ${P06_CLAUDE_BUDGET.block.maxGenerativeProcesses} processes, ${P06_CLAUDE_BUDGET.block.maxGrossTokens} gross / ${P06_CLAUDE_BUDGET.block.maxNewTokens} new, ${P06_CLAUDE_BUDGET.block.maxWallClockMs} ms, ${P06_CLAUDE_BUDGET.block.maxNativeActivityEvents} native turn events.`);
	lines.push(`- Provider caps per block: Claude ${P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.max5hPp} pp short / ${P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.maxWeeklyPp} pp weekly; reserves ${P06_CLAUDE_BUDGET.reserve5hPct}% short / ${P06_CLAUDE_BUDGET.reserveWeeklyPct}% weekly; additional USD ${P06_CLAUDE_BUDGET.additionalUsd}.`);
	lines.push("- Traditional orchestrator may consume the full per-arm budget directly or delegate; workers aggregate is recorded when delegation is used. No individual role subcaps remain from v1.");
	lines.push("");
	lines.push("## Offline integration simulation");
	lines.push("");
	for (const run of result.offlineIntegration.runs) {
		lines.push(`### ${run.arm} (${run.mode})`);
		lines.push(`- runId: \`${run.runId}\`; passed: **${run.passed}**; turns: ${run.turnsExecuted}; native session persisted (simulated): ${run.nativeSessionPersisted}; external mods: ${run.externalModificationsApplied.join(",")}.`);
		lines.push(`- Verification: ${run.verificationResults.map((v) => `T${v.turn}=${v.passed ? "PASS" : "FAIL"}(defects=${v.defectsCount},hidden=${v.hiddenVectorsPassed}/${v.hiddenVectorsTotal})`).join(", ")}; executions: ${run.verificationExecutions}; verification OS processes: ${run.verificationOsProcesses}.`);
		lines.push(`- Accounting: processes=${run.usage.generativeProcesses}, OS processes=${run.usage.osProcesses}, native sessions=${run.usage.nativeSessions}, gross=${run.usage.grossTokens}, new=${run.usage.newTokens}, events=${run.usage.nativeActivityEvents}, modelCalls=${run.usage.modelCallsObserved}, toolCalls=${run.usage.toolCallsObserved}, elapsedMs=${run.usage.wallClockMs}, accumulatedProcessMs=${run.usage.accumulatedProcessMs}; budget violations: ${run.budgetViolations.length}.`);
		lines.push(`- Checks: ${Object.entries(run.checks).map(([k, v]) => `${k}=${v}`).join("; ")}.`);
		lines.push("");
	}
	lines.push("- Simulated deterministic transport proves route code, session ID branching and accounting logic with zero inference; it does NOT prove real Claude authentication, model/effort identity, native session continuity or OS isolation.");
	lines.push("");
	lines.push("## Quota source status");
	lines.push("");
	lines.push(`- Verified live non-generative source configured: **${result.quotaSourceStatus.verifiedLiveNonGenerativeSourceConfigured}**.`);
	lines.push(`- Status: ${result.quotaSourceStatus.status}.`);
	lines.push(`- Prohibited probe: ${result.quotaSourceStatus.prohibitedProbe}.`);
	lines.push("- Offline tests exercised the disk-IPC reader/responder with an explicitly simulated non-generative source, freshness and binding validation, pre-turn preventive reserve gates and post-turn delta checks.");
	lines.push("- Preventive gates reserve allowance from fresh headroom before a turn; post-turn gates detect actual deltas and stop further turns, but already-billed provider requests cannot be undone. Unknown/stale/bound-mismatch measurements fail closed.");
	lines.push("");
	lines.push("## Isolation negative checks");
	lines.push("");
	lines.push(`- Verifier child confinement: passed=${result.isolationNegativeChecks.verifierSandbox.passed}; oracle read denied=${result.isolationNegativeChecks.verifierSandbox.readOracleDenied}; outside write denied=${result.isolationNegativeChecks.verifierSandbox.writeOutsideDenied}; child process denied=${result.isolationNegativeChecks.verifierSandbox.childProcessDenied}; verifier rejected malicious code=${result.isolationNegativeChecks.verifierSandbox.verifierRejectedMaliciousCode}.`);
	lines.push(`- Credential env sanitization: passed=${result.isolationNegativeChecks.credentialEnv.passed}; removed keys count=${result.isolationNegativeChecks.credentialEnv.removedKeys.length}.`);
	lines.push(`- ARM/Engram overlap guard rejects invalid configurations: ${result.isolationNegativeChecks.armAndEngramNamespaceGuard.reasons.length > 0}; ${result.isolationNegativeChecks.armAndEngramNamespaceGuard.reasons.join("; ")}.`);
	lines.push(`- Scope: ${result.isolationNegativeChecks.scopeNote}`);
	lines.push("");
	lines.push("## Model revision variable");
	lines.push("");
	lines.push(`- OpenCode Go development session: requested alias \`${P06_MODEL_REVISION_OBSERVATIONS.opencodeGoDevelopment.requestedModelAlias}\`, runtime-reported label \`${P06_MODEL_REVISION_OBSERVATIONS.opencodeGoDevelopment.runtimeReportedModelLabel}\`; classification: ${P06_MODEL_REVISION_OBSERVATIONS.opencodeGoDevelopment.effectiveRevisionClassification}.`);
	lines.push(`- CommandCode experimental catalog: requested alias \`${P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.requestedModelAlias}\`, announced name \`${P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.announcedName}\`; classification: ${P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.effectiveRevisionClassification}. Do not assume simultaneous update.`);
	lines.push("- Historical 1017 records and unknown-revision records are preserved without retrospective reclassification; predictor revision matching prevents automatic equivalence across differing/unknown revisions.");
	lines.push("");
	lines.push("## Audit recovery and authorization");
	lines.push("");
	lines.push(`- Independent audit of commit ${result.auditRecovery.auditedCommit} returned BLOCKED; Engram #${result.auditRecovery.engramObservationId}, idu_decide #${result.auditRecovery.iduDecideId}.`);
	lines.push("- Recovered critical blockers: " + result.auditRecovery.criticalBlockers.join("; ") + ".");
	lines.push("- LIVE authorization remains blocked by:");
	for (const b of result.authorizationBlockers) lines.push(`  - ${b}`);
	lines.push("- Historical v1 artifacts under `~/poda-runs/p06-claude-prep` are preserved; v2 artifacts are written under `~/poda-runs/p06-claude-prep-v2`.");
	lines.push("");
	return lines.join("\n");
}

export async function runP06ClaudeOfflineReadiness(options: { rootDir?: string } = {}): Promise<P06ClaudeReadinessResultV2> {
	const rootDir = options.rootDir ?? join(homedir(), "poda-runs", "p06-claude-prep-v2");
	const artifactsDir = join(rootDir, "artifacts");
	const readinessRoot = join(rootDir, "readiness");
	rmSync(readinessRoot, { recursive: true, force: true });
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(readinessRoot, { recursive: true });
	const failures: string[] = [];
	if (P06_CLAUDE_CONCEPTUAL_NAME !== "P06-CLAUDE") failures.push("conceptual name mismatch");
	if (P06_CLAUDE_POLICY_VERSION !== "p06-claude-policy/v2") failures.push("policy version mismatch");
	if (!P06_CLAUDE_HISTORICAL_POLICY_VERSIONS.includes("p06-claude-policy/v1")) failures.push("v1 historical policy ref missing");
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
	if (P06_CLAUDE_POLICY.cachePolicy.reuseCorrectedInstrumentation !== true || P06_CLAUDE_POLICY.cachePolicy.noGenerativeWarmups !== true) failures.push("cache policy mismatch");
	if (P06_CLAUDE_POLICY.predictorShadowOnly !== true || P06_CLAUDE_POLICY.noAutonomousLearning !== true) failures.push("predictor/autonomy safety mismatch");
	if (P06_CLAUDE_BUDGET.additionalUsd !== 0 || P06_CLAUDE_BUDGET.reserve5hPct !== 20 || P06_CLAUDE_BUDGET.reserveWeeklyPct !== 25) failures.push("budget reserve/USD mismatch");
	if (P06_CLAUDE_BUDGET.block.maxTaskRuns !== 2 || P06_CLAUDE_BUDGET.block.maxGrossTokens !== 800_000 || P06_CLAUDE_BUDGET.block.maxNewTokens !== 160_000) failures.push("block budget mismatch");
	if (P06_CLAUDE_BUDGET.traditional.sharedFungibleTaskRunBudget !== true || P06_CLAUDE_BUDGET.traditional.roleSubcapsApplied !== false) failures.push("v2 fungible traditional budget mismatch");
	if (P06_CLAUDE_BUDGET.taskRun.maxGrossTokens !== 400_000 || P06_CLAUDE_BUDGET.taskRun.maxNewTokens !== 80_000) failures.push("task-run cap mismatch");

	const namespaces: P06ClaudeNamespace[] = (["traditional", "poda"] as const).map((arm) => createClaudeNamespace(readinessRoot, arm));
	const isolation = checkClaudeNamespacesIsolated(namespaces, readinessRoot);
	if (!isolation.isolated) failures.push(`engram isolation: ${isolation.reasons.join("; ")}`);

	const fixtureSha256 = manifestHashP06ClaudeFixture();
	const missionRuns: P06ClaudeReadinessResultV2["missionChecks"]["runs"] = [];
	for (const arm of P06_CLAUDE_POLICY.minimalPilot.armOrder as readonly P06ClaudeArm[]) {
		const workspace = join(readinessRoot, "runs", `${P06_CLAUDE_MISSION.taskId}-${arm}`, "workspace");
		createP06ClaudeMissionFixture(workspace);
		const starterVerification = verifyP06ClaudeMissionDetailed(workspace);
		if (starterVerification.passed) failures.push(`${arm}: starter must not pass verifier`);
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
		const runRecord = {
			arm,
			executorId: P06_CLAUDE_PROVIDER_BINDING.requestedModel,
			passed: finalVerification.passed,
			starterVerificationPassed: starterVerification.passed,
			finalVerification,
			turnsPrepared: P06_CLAUDE_MISSION.turns.length,
			externalModificationsApplied: [2, 3],
			externalFilesWritten: [...new Set(externalFilesWritten)],
			workspace,
			notes: [
				"Scripted deterministic fixture/reference-solution validation only; zero generative calls.",
				"Node permission confinement applied to verifier child processes.",
			],
		};
		missionRuns.push(runRecord);
		writeJson(join(artifactsDir, `fixture-run-${P06_CLAUDE_MISSION.taskId}-${arm}.json`), runRecord);
	}
	if (missionRuns.length !== 2) failures.push(`expected 2 fixture arms, got ${missionRuns.length}`);
	const fixtureReady = failures.length === 0;

	// Budget/gate v2 offline checks (fungible, mandatory reconciliation, direct traditional).
	const baseRole = {
		generativeProcesses: 2,
		osProcesses: 2,
		nativeSessions: 1,
		turns: 3,
		grossTokens: 150_000,
		newTokens: 30_000,
		wallClockMs: 30_000,
		nativeActivityEvents: 10,
		modelCallsObserved: 3,
		toolCallsObserved: 2,
		verificationExecutions: 0,
	};
	const directOrch = { ...baseRole, generativeProcesses: 1, osProcesses: 1, grossTokens: 360_000, newTokens: 70_000, wallClockMs: 200_000, nativeActivityEvents: 25 };
	const directUsage = {
		taskId: P06_CLAUDE_MISSION.taskId,
		arm: "traditional" as const,
		generativeProcesses: 1,
		osProcesses: 1,
		nativeSessions: 1,
		turns: 3,
		grossTokens: 360_000,
		newTokens: 70_000,
		wallClockMs: 210_000,
		accumulatedProcessMs: 200_000,
		nativeActivityEvents: 25,
		verificationExecutions: 3,
		verificationOsProcesses: 15,
		modelCallsObserved: 3,
		toolCallsObserved: 2,
		additionalUsd: 0,
		delegationUsed: false,
		orchestrator: directOrch,
	};
	const directViolations = evaluateP06ClaudeTaskRunUsage(directUsage as never);
	if (directViolations.length > 0) failures.push(`v2 direct traditional usage should be fungible within shared caps: ${directViolations.join(", ")}`);
	const overUsage = evaluateP06ClaudeTaskRunUsage({ ...directUsage, grossTokens: 400_001, orchestrator: { ...directOrch, grossTokens: 400_001 } } as never);
	if (!overUsage.some((v) => v.startsWith("taskRun.grossTokens"))) failures.push("task gross cap not enforced");
	const missingRole = evaluateP06ClaudeTaskRunUsage({ ...directUsage, orchestrator: undefined } as never);
	if (!missingRole.includes("traditional.orchestrator.record.missing")) failures.push("missing role record not rejected");
	const missingWorker = evaluateP06ClaudeTaskRunUsage({ ...directUsage, delegationUsed: true } as never);
	if (!missingWorker.includes("traditional.workers.record.missing_when_delegation_used")) failures.push("delegation without worker record not rejected");
	const mismatchRole = evaluateP06ClaudeTaskRunUsage({ ...directUsage, grossTokens: 359_999 } as never);
	if (!mismatchRole.includes("traditional.roleAccounting.grossTokens.mismatch")) failures.push("role/total mismatch not rejected");
	const directCoordination = evaluateP06ClaudeTaskRunUsage({
		...directUsage,
		grossTokens: 350_000,
		newTokens: 68_000,
		accumulatedProcessMs: 50_000,
		orchestrator: { ...directOrch, grossTokens: 250_000, newTokens: 48_000, wallClockMs: 30_000, nativeActivityEvents: 10 },
		workers: { ...baseRole, generativeProcesses: 1, osProcesses: 1, nativeSessions: 1, turns: 1, grossTokens: 100_000, newTokens: 20_000, wallClockMs: 20_000, nativeActivityEvents: 4, modelCallsObserved: 1, toolCallsObserved: 1 },
		generativeProcesses: 2,
		osProcesses: 2,
		nativeSessions: 2,
		nativeActivityEvents: 14,
		modelCallsObserved: 4,
		toolCallsObserved: 3,
		delegationUsed: true,
	} as never);
	if (directCoordination.length > 0) failures.push(`v2 coordinated usage exceeding old orchestrator subcap should pass shared cap: ${directCoordination.join(", ")}`);

	const quotaNow = new Date();
	const quota: P06ClaudeQuotaState = {
		fresh: true,
		sourceVerifiedNonGenerative: true,
		capturedAt: quotaNow.toISOString(),
		boundRunId: P06_CLAUDE_RUN_ID,
		boundAccountLabel: "claude-offline-test",
		boundSubscriptionLabel: "offline-subscription",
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
		newRunId: P06_CLAUDE_RUN_ID,
		nowMs: quotaNow.getTime(),
	});
	if (!gateOk.allowed) failures.push(`block gate should allow traditional first: ${gateOk.reasons.join("; ")}`);
	const gateQuotaUnverified = evaluateP06ClaudeBlockStart({
		arm: "traditional",
		blockUsage: emptyClaudeBlockUsage(),
		quota: { ...quota, sourceVerifiedNonGenerative: false },
		completedArms: { traditional: false, poda: false },
		priorControlFailure: false,
		newAuthorizationReference: "p06-claude-offline-simulated",
		newRunId: P06_CLAUDE_RUN_ID,
		nowMs: quotaNow.getTime(),
	});
	if (gateQuotaUnverified.allowed) failures.push("unverified non-generative quota source must fail closed");
	const gateOrder = evaluateP06ClaudeBlockStart({
		arm: "poda",
		blockUsage: emptyClaudeBlockUsage(),
		quota,
		completedArms: { traditional: false, poda: false },
		priorControlFailure: false,
		newAuthorizationReference: "p06-claude-offline-simulated",
		newRunId: P06_CLAUDE_RUN_ID,
		nowMs: quotaNow.getTime(),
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
		nowMs: quotaNow.getTime(),
	});
	if (gateControlFailure.allowed) failures.push("control_failure gate must fail closed without new authorization");

	// Offline integration simulation through both real route stacks.
	const offlineIntegration = await runP06ClaudeOfflineIntegration({ rootDir: join(readinessRoot, "integration") });
	if (!offlineIntegration.passed) failures.push(`offline integration failed: ${offlineIntegration.failures.join("; ")}`);

	// Effective isolation negative checks.
	const verifierSandbox = runP06ClaudeVerifierIsolationNegativeCheck({ rootDir: join(readinessRoot, "isolation-negative") });
	if (!verifierSandbox.passed) failures.push("verifier sandbox negative check failed");
	const credentialEnv = verifyP06ClaudeCredentialIsolationNegativeCheck();
	if (!credentialEnv.passed) failures.push("credential env isolation negative check failed");
	const overlapGuard = verifyP06ClaudeArmIsolation({
		armA: { arm: "traditional", workspace: join(readinessRoot, "same"), engramDataDir: join(readinessRoot, "same", "engram"), engramProjectId: "p06-claude-x", engramProjectEnv: "p06-claude-x" },
		armB: { arm: "poda", workspace: join(readinessRoot, "same"), engramDataDir: join(readinessRoot, "same", "engram"), engramProjectId: "p06-claude-x", engramProjectEnv: "p06-claude-x" },
		realEngramDir: join(homedir(), ".engram"),
	});
	if (overlapGuard.isolated || overlapGuard.reasons.length === 0) failures.push("arm/Engram overlap guard did not reject negative configuration");

	const offlineIntegrationReady = fixtureReady && offlineIntegration.passed && verifierSandbox.passed && credentialEnv.passed && !overlapGuard.isolated;
	const authorizationBlockers = [
		"C2: effective Claude runtime model identifier, effort, OAuth subscription endpoint and account require fresh live preflight evidence (not executed).",
		"C4: no verified non-generative live Claude quota source configured; quotaPolicy.verifiedLiveSource is null and claude -p \"/usage\" is forbidden.",
		"C5: live Claude agent process runs same-user without OS-level sandbox/AppContainer; only config-level namespace/credential guards and verifier child Node permission confinement are proven offline.",
	];
	const quotaSourceStatus: P06ClaudeReadinessResultV2["quotaSourceStatus"] = {
		verifiedLiveNonGenerativeSourceConfigured: false,
		status: P06_CLAUDE_POLICY.quotaPolicy.liveQuotaSourceStatus,
		prohibitedProbe: P06_CLAUDE_POLICY.quotaPolicy.probeCommandForbidden,
		liveExecutionBlocked: true,
		limitations: [
			"No live quota probe was executed; claude -p \"/usage\" is not assumed non-generative and is forbidden.",
			"Offline integration exercised the disk-IPC control-plane contract with an explicitly simulated non-generative source; that does not certify a live source.",
			"Post-turn quota checks are reactive: already-billed requests cannot be undone; only pre-turn reserve gates are preventive.",
		],
	};
	const policySnapshot: Record<string, unknown> = {
		policyVersion: P06_CLAUDE_POLICY_VERSION,
		historicalPolicyVersions: P06_CLAUDE_HISTORICAL_POLICY_VERSIONS,
		conceptualName: P06_CLAUDE_CONCEPTUAL_NAME,
		taskId: P06_CLAUDE_MISSION.taskId,
		minimalPilot: P06_CLAUDE_POLICY.minimalPilot,
		tracks: P06_CLAUDE_POLICY.tracks,
		providerAndSubscriptionSeparation: P06_CLAUDE_POLICY.providerAndSubscriptionSeparation,
		cachePolicy: P06_CLAUDE_POLICY.cachePolicy,
		quotaPolicy: P06_CLAUDE_POLICY.quotaPolicy,
		modelRevisionPolicy: P06_CLAUDE_POLICY.modelRevisionPolicy,
		authorization: P06_CLAUDE_POLICY.authorization,
		stopConditions: P06_CLAUDE_POLICY.stopConditions,
		renewal: P06_CLAUDE_POLICY.renewal,
		providerBinding: P06_CLAUDE_PROVIDER_BINDING,
		budget: P06_CLAUDE_BUDGET,
		preflightRequirements: P06_CLAUDE_PREFLIGHT_REQUIREMENTS,
		modelRevisionObservations: P06_MODEL_REVISION_OBSERVATIONS,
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

	const result: P06ClaudeReadinessResultV2 = {
		schemaVersion: 2,
		runId: "p06-claude-offline-readiness-v2",
		generatedAt: nowIso(),
		policyVersion: P06_CLAUDE_POLICY_VERSION,
		historicalPolicyVersions: P06_CLAUDE_HISTORICAL_POLICY_VERSIONS,
		conceptualName: P06_CLAUDE_CONCEPTUAL_NAME,
		targetBlockRunId: P06_CLAUDE_RUN_ID,
		fixtureReady,
		offlineIntegrationReady,
		liveExecutionReady: false,
		liveAuthorized: false,
		readyForAuthorization: false,
		authorizationBlockers,
		offlineSimulation: true,
		experimentalGenerativeCalls: 0,
		claudeExperimentalInferenceCalls: 0,
		failures,
		policySnapshot,
		missionChecks: { fixtureSha256, runs: missionRuns },
		engramIsolation: {
			isolated: isolation.isolated,
			reasons: isolation.reasons,
			namespaces: namespaces.map((ns) => ({
				arm: ns.arm,
				projectId: ns.projectId,
				dataDirLabel: `engram-isolated/${P06_CLAUDE_MISSION.taskId}-${ns.arm}`,
			})),
			scopeNote: "Directory/project separation is config-level, not an OS filesystem sandbox; overlap guard is proven by negative test.",
		},
		offlineIntegration,
		isolationNegativeChecks: {
			verifierSandbox,
			credentialEnv,
			armAndEngramNamespaceGuard: overlapGuard,
			scopeNote: "Verifier child runs under Node permission model (read-only workspace + one hidden input file, no writes, no child processes). Live Claude agent process OS-level isolation remains a residual and blocks LIVE.",
		},
		quotaSourceStatus,
		modelRevisionObservations: P06_MODEL_REVISION_OBSERVATIONS,
		auditRecovery: {
			auditVerdict: "BLOCKED",
			auditedCommit: "45f8704",
			engramObservationId: 8406,
			iduDecideId: 1323,
			criticalBlockers: [
				"C1: traditional 200k/40k/120s subcaps forced delegation or penalized direct execution",
				"C2: Claude not connected to SupportedRealStockHarness; requested model/endpoint unverified",
				"C3: readiness only validated fixtures/reference solutions, not three-turn execution",
				"C4: quota observations were declarations; no non-generative Claude source; claude -p /usage may consume quota",
				"C5: isolation flags were asserted, not demonstrated by negative tests; hidden oracle/process descendants unproven",
				"C6: Claude-specific instrumentation/accounting and missing mandatory records not enforced",
			],
		},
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
		hiddenOraclePolicy: "Hidden expected outputs remain in host memory only; only input vectors are written to one temp file per run; verifier child is Node-permission-confined to workspace+input read only.",
	});
	writeJson(join(artifactsDir, "readiness-summary.json"), result);
	writeJson(join(artifactsDir, "offline-integration-summary.json"), offlineIntegration);
	writeJson(join(artifactsDir, "isolation-negative-checks.json"), {
		verifierSandbox,
		credentialEnv,
		armAndEngramNamespaceGuard: overlapGuard,
	});
	writeJson(join(artifactsDir, "quota-source-status.json"), quotaSourceStatus);
	writeJson(join(artifactsDir, "model-revision-observations.json"), P06_MODEL_REVISION_OBSERVATIONS);
	writeFileSync(join(artifactsDir, "REPORT.md"), buildClaudeReadinessReport(result), "utf8");
	return result;
}
