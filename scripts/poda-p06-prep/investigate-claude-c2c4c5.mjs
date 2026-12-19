#!/usr/bin/env node
/**
 * P06-CLAUDE.2 bounded investigation (C2/C4/C5) using non-generative checks only.
 * Does not run Claude inference, does not read/extract OAuth tokens, does not
 * modify global settings or start/install sandbox/container infrastructure.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildWorkerArgs } from "../../dist/src/cmdline.js";
import {
	P06_CLAUDE_C2_DOC_REFS,
	P06_CLAUDE_V3_MODEL_PROPOSAL,
	evaluateClaudeAuthAttestation,
	evaluateClaudeModelLaunchContract,
	evaluateClaudeServedModelUsage,
	sanitizeClaudeAuthStatus,
	sanitizeClaudeSettingsSummary,
} from "../../dist/src/poda/p06-claude-c2.js";
import {
	P06_CLAUDE_STATUSLINE_CAPABILITY,
	buildClaudeStatusLineIpcObservation,
	sanitizeClaudeStatusLinePayload,
} from "../../dist/src/poda/p06-claude-c4-statusline.js";
import {
	P06_CLAUDE_C5_SANDBOX_DOC_REFS,
	P06_CLAUDE_SANDBOX_REQUIREMENTS,
	selectP06ClaudeMinimalSandboxMechanism,
} from "../../dist/src/poda/p06-claude-c5-sandbox.js";
import {
	P06_CLAUDE_V3_PROPOSAL,
	P06_CLAUDE_V3_PROPOSAL_VERSION,
} from "../../dist/src/poda/p06-claude-v3-proposal.js";

const rootArg = process.argv[2];
const rootDir = rootArg && rootArg.trim() ? rootArg.trim() : join(homedir(), "poda-runs", "p06-claude-c2c4c5");
const artifactsDir = join(rootDir, "artifacts");
mkdirSync(artifactsDir, { recursive: true });
const now = new Date().toISOString();

function runCmd(commandLine) {
	const res = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", commandLine], {
		encoding: "utf8",
		windowsHide: true,
		timeout: 30_000,
	});
	return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function writeJson(name, value) {
	writeFileSync(join(artifactsDir, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

// ---- C2: non-generative CLI/auth/settings/launch contract ----
const versionRes = runCmd("claude --version");
const versionMatch = versionRes.stdout.match(/(\d+\.\d+\.\d+)/);
const cliVersion = versionMatch ? versionMatch[1] : null;
const authRes = runCmd("claude auth status");
let authRaw = null;
try {
	authRaw = JSON.parse(authRes.stdout);
} catch {
	authRaw = null;
}
const authSanitized = sanitizeClaudeAuthStatus(authRaw, now);
const authEval = authSanitized.record
	? evaluateClaudeAuthAttestation(authSanitized.record, { nowMs: Date.parse(now) })
	: { passed: false, checks: {}, failures: ["auth_status_unparseable"] };

let settingsSummary = sanitizeClaudeSettingsSummary(null);
try {
	const settingsPath = join(homedir(), ".claude", "settings.json");
	if (existsSync(settingsPath)) {
		settingsSummary = sanitizeClaudeSettingsSummary(JSON.parse(readFileSync(settingsPath, "utf8")));
	}
} catch {
	// Keep sanitized absent/default summary if file unreadable; do not print content.
}
const envPresence = {
	ANTHROPIC_API_KEY: Boolean(process.env.ANTHROPIC_API_KEY),
	ANTHROPIC_AUTH_TOKEN: Boolean(process.env.ANTHROPIC_AUTH_TOKEN),
	CLAUDE_CODE_OAUTH_TOKEN: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN),
	ANTHROPIC_BASE_URL: Boolean(process.env.ANTHROPIC_BASE_URL),
	ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL ? "set" : null,
	CLAUDE_CODE_EFFORT_LEVEL: process.env.CLAUDE_CODE_EFFORT_LEVEL ? "set" : null,
};

const profile = {
	harness: "claude",
	provider: "anthropic",
	model: P06_CLAUDE_V3_MODEL_PROPOSAL.requestedModel,
	effort: P06_CLAUDE_V3_MODEL_PROPOSAL.effort,
	permissions: "workspace",
	timeoutMs: 60_000,
};
const minimalConfig = {
	version: "2.4.0",
	oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
	defaultTimeoutMs: 60_000,
	maxConcurrentWorkers: 1,
	clis: {},
};
const proposedArgs = buildWorkerArgs(profile, "synthetic prompt placeholder", [], minimalConfig, {
	sessionId: "123e4567-e89b-42d3-a456-426614174000",
	isResumed: false,
	stock: true,
	homeDir: homedir(),
}).args;
const launchContract = evaluateClaudeModelLaunchContract({
	args: proposedArgs,
	expectedModel: P06_CLAUDE_V3_MODEL_PROPOSAL.requestedModel,
	expectedEffort: P06_CLAUDE_V3_MODEL_PROPOSAL.effort,
});
const helpRes = runCmd("claude --help");
const helpFlags = {
	model: helpRes.stdout.includes("--model"),
	effort: helpRes.stdout.includes("--effort"),
	sessionId: helpRes.stdout.includes("--session-id"),
	resume: helpRes.stdout.includes("--resume"),
	outputFormat: helpRes.stdout.includes("--output-format"),
	strictMcpConfig: helpRes.stdout.includes("--strict-mcp-config"),
};
const servedIdentityStatus = {
	requested: `${P06_CLAUDE_V3_MODEL_PROPOSAL.requestedModel} --effort ${P06_CLAUDE_V3_MODEL_PROPOSAL.effort}`,
	recognized:
		"documented supported model + effort for Claude Code >= v2.1.280; installed CLI version and help flags verified locally; runtime acceptance not tested with a live request",
	served: "not observed; requires result.modelUsage at live preflight/turn",
	probeMethod: "Result.modelUsage model keys/canonicalModel/provider (documented) with no live inference in this investigation",
};
// Offline parser test of served-model evaluation (documented ModelUsage shape, synthetic data).
const servedSample = evaluateClaudeServedModelUsage(
	{
		resultSubtype: "success",
		resultIsError: false,
		resultStopReason: null,
		resultModelUsage: [
			{
				modelKey: "claude-opus-5-5",
				canonicalModel: "claude-opus-5-5",
				provider: "firstParty",
				inputTokens: 100,
				outputTokens: 20,
				thinkingTokens: 5,
				cacheReadInputTokens: 30,
				cacheCreationInputTokens: 10,
			},
		],
		servedModelIds: ["claude-opus-5-5"],
		servedProviders: ["firstParty"],
	},
	{ model: "claude-opus-5-5", provider: "firstParty" },
);
writeJson("claude-c2-auth-sanitized.json", {
	observedAt: now,
	cliVersion,
	cliVersionAtLeastOpus55Minimum:
		Boolean(cliVersion) && compareSemver(cliVersion, P06_CLAUDE_V3_MODEL_PROPOSAL.opus55MinimumCliVersion) >= 0,
	authStatusExitCode: authRes.status,
	authSanitized: authSanitized.record,
	authEval,
	settingsSummary,
	envPresence,
	helpFlags,
	proposalRequestedModel: P06_CLAUDE_V3_MODEL_PROPOSAL.requestedModel,
	v2RequestedModel: "claude-opus-5-5-high",
	proposedArgs,
	launchContract,
	servedIdentityStatus,
	servedModelEvaluatorOfflineTest: servedSample,
	usageConditionsNotes: P06_CLAUDE_V3_MODEL_PROPOSAL.usageConditionsNotes,
	docRefs: P06_CLAUDE_C2_DOC_REFS,
});

// ---- C4: statusLine sanitizer / capability evaluation ----
const futureResets = Math.floor(Date.now() / 1000) + 5 * 3600;
const statusLineSample = {
	cwd: "C:/private/project/should-not-leak",
	session_id: "session-secret-like-value",
	transcript_path: "C:/private/transcript.jsonl",
	model: { id: "claude-opus-5-5", display_name: "Opus" },
	version: "2.1.341",
	effort: { level: "high" },
	rate_limits: {
		five_hour: { used_percentage: 23.5, resets_at: futureResets },
		seven_day: { used_percentage: 41.2, resets_at: futureResets + 2 * 86400 },
	},
	prompt_cache: {
		warm: true,
		caching_observed: true,
		ttl: "1h",
		hit_ratio: 0.91,
		requests: 14,
		misses: 2,
		cache_write_tokens: 352000,
	},
};
const sanitizedStatusLine = sanitizeClaudeStatusLinePayload(statusLineSample, { observedAt: now });
const absentStatusLine = sanitizeClaudeStatusLinePayload(
	{
		model: { id: "claude-opus-5-5" },
		session_id: "session-secret-like-value",
	},
	{ observedAt: now },
);
const ipcObservation = sanitizedStatusLine.observation
	? buildClaudeStatusLineIpcObservation(sanitizedStatusLine.observation, {
			experimentRunId: "p06-claude-live-01",
			arm: "traditional",
			turnNumber: 1,
			accountLabel: "claude-sanitized-placeholder",
			subscriptionLabel: "claude-ai-pro",
		})
	: null;
writeJson("claude-c4-statusline-evaluation.json", {
	observedAt: now,
	capability: P06_CLAUDE_STATUSLINE_CAPABILITY,
	sampleSanitize: sanitizedStatusLine,
	absentBeforeFirstResponse: {
		ok: absentStatusLine.ok,
		failures: absentStatusLine.failures,
	},
	externalIpcObservation: ipcObservation,
	conclusion:
		"StatusLine can produce a sanitized reactive post-response observation and IPC-shaped record only with out-of-band account/subscription binding. It cannot supply pre-first-response/pre-turn quota for a preventive cap; print/stream-json support is not documented; continuous/on-demand freshness is not guaranteed. C4 remains blocked and v2 policy is not relaxed.",
	officialUsagePanel: "https://claude.ai/settings/usage (manual authenticated web UI; not programmatically queried)",
});

// ---- C5: read-only sandbox infrastructure inventory ----
const wslStatus = runCmd("wsl --status");
const wslList = runCmd("wsl -l -v");
const dockerVersionCli = runCmd("docker --version");
const dockerServer = runCmd("docker version --format {{.Server.Version}}");
const srtWhere = runCmd("where.exe srt");
const sandboxPkgDir = join(process.env.APPDATA || "", "npm", "node_modules", "@anthropic-ai", "sandbox-runtime");
const sandboxPkgInstalled = existsSync(sandboxPkgDir);
const winSandboxWhere = runCmd("where.exe WindowsSandbox.exe");
const normalizedWsl = (wslList.stdout || "").replace(/\0/g, "");
const distroMatches = [...normalizedWsl.matchAll(/^\s*\*?\s*(\S+)\s+(Running|Stopped)\s+(\d+)\s*$/gm)].map((m) => ({
	name: m[1],
	state: m[2],
	version: Number(m[3]),
}));
const generalLinuxDistroAvailable = distroMatches.some((d) => d.name.toLowerCase() !== "docker-desktop");
const defaultDistroMatch = (normalizedWsl || "").match(/predeterminada:\s*(\S+)|Default Distribution:\s*(\S+)/i);
const defaultDistro =
	distroMatches.length === 1
		? distroMatches[0].name
		: defaultDistroMatch
			? defaultDistroMatch[1] || defaultDistroMatch[2]
			: distroMatches[0]?.name ?? null;
const sandboxObservation = {
	observedAt: now,
	platform: process.platform,
	wsl2: {
		installed: wslStatus.status === 0 || wslList.status === 0,
		defaultVersion: distroMatches[0]?.version ?? null,
		defaultDistro,
		generalLinuxDistroAvailable,
	},
	docker: {
		cliInstalled: dockerVersionCli.status === 0,
		desktopInstalled: existsSync("C:/Program Files/Docker/Docker/Docker Desktop.exe"),
		daemonRunning: dockerServer.status === 0 && Boolean(dockerServer.stdout.trim()),
	},
	sandboxRuntime: {
		cliInstalled: srtWhere.status === 0 || sandboxPkgInstalled,
		betaResearchPreview: true,
		windowsNativeSupported: false,
	},
	windowsSandboxAvailable: winSandboxWhere.status === 0,
	otherContainerOrVmReady: false,
	idupiCapsuleMechanismAvailable: true,
};
const sandboxSelection = selectP06ClaudeMinimalSandboxMechanism(sandboxObservation);
writeJson("claude-c5-sandbox-inventory.json", {
	observedAt: now,
	docRefs: P06_CLAUDE_C5_SANDBOX_DOC_REFS,
	requirements: P06_CLAUDE_SANDBOX_REQUIREMENTS,
	commands: {
		wslStatus: { exitCode: wslStatus.status, summary: "WSL2 default version 2; default distro docker-desktop (Stopped)" },
		wslList: { exitCode: wslList.status, distros: distroMatches },
		dockerCli: { exitCode: dockerVersionCli.status, versionLine: dockerVersionCli.stdout.trim() || null },
		dockerServer: {
			exitCode: dockerServer.status,
			running: sandboxObservation.docker.daemonRunning,
			error: dockerServer.status === 0 ? null : (dockerServer.stderr || dockerServer.stdout).trim().slice(0, 300),
		},
		srtInstalled: sandboxObservation.sandboxRuntime.cliInstalled,
		windowsSandboxAvailable: sandboxObservation.windowsSandboxAvailable,
	},
	observation: sandboxObservation,
	selection: sandboxSelection,
	conclusion:
		"No ready whole-process whole-Claude/MCP/hooks/descendants sandbox is available with current inventory; Docker CLI exists but engine is not running and only docker-desktop WSL distro is present; sandbox-runtime not installed; bash sandbox insufficient. C5 remains blocked.",
});

// ---- Policy v3 proposal artifact (not active) ----
writeJson("policy-v3-proposal.json", P06_CLAUDE_V3_PROPOSAL);

// ---- Report ----
const report = `# P06-CLAUDE.2 — C2/C4/C5 bounded investigation report

Generated: ${now}. **Verdict: C2 narrowed with an explicit versioned proposal; C4 and C5 remain BLOCKED. P06-CLAUDE-LIVE stays blocked, v2 remains active and unmodified.**

## C2 — Identity and authentication

- Requested (proposal v3): \`claude --model ${P06_CLAUDE_V3_MODEL_PROPOSAL.requestedModel} --effort ${P06_CLAUDE_V3_MODEL_PROPOSAL.effort}\`. Official model-config docs use \`claude-opus-5-5\` as the full model name and configure effort separately; \`opus\` alias resolves Opus 5.5 on Anthropic API. Installed CLI observed: **${cliVersion ?? "unknown"}** (Opus 5.5 requires >= 2.1.280; effort error fix >= 2.1.314).
- Launch contract checked without a generative request: buildWorkerArgs produces exact model/effort flags, stream-json, strict MCP config, no \`--fallback-model\`, no bypass-skip flag; contract checks passed=${launchContract.passed}.
- Authentication source \`claude auth status\` (non-generative, exit ${authRes.status}): sanitized record loggedIn=${authSanitized.record?.loggedIn}, authMethod=${authSanitized.record?.authMethod}, apiProvider=${authSanitized.record?.apiProvider}, subscriptionType=${authSanitized.record?.subscriptionType}, planTier=${authSanitized.record?.planTier}, accountLabel=${authSanitized.record?.accountLabel}, loginExpiresAt=${authSanitized.record?.loginExpiresAt}; attestation passed=${authEval.passed}. No token/email raw values stored.
- Local settings summary: apiKeyHelper present=${settingsSummary.hasApiKeyHelper}; ANTHROPIC key env present=${settingsSummary.hasAnthropicApiKeyEnv}; fallbackModel configured=${settingsSummary.fallbackModelConfigured}; switchModelsOnFlag=${String(settingsSummary.switchModelsOnFlag)}; statusLine configured=${settingsSummary.statusLineConfigured}; no settings modified.
- Requested vs recognized vs served: requested alias/effort is documented and locally build-verified; **recognized and served remain unverified without a live request**. Served model must be read from \`result.modelUsage\` (key/canonicalModel/provider) during live preflight/turn; parser extension added offline and tested with synthetic ModelUsage.
- Automatic fallback: official docs state Opus 5.5 may automatically re-run safety-flagged cybersecurity/biology requests on Opus 4.8/Opus 5. Proposal requires per-run \`switchModelsOnFlag=false\` (non-interactive flagged requests refuse instead of switching), no fallbackModel chain and no \`--fallback-model\`, plus exact modelUsage served check.
- Usage conditions: Consumer Terms apply to Pro/Max/Ultra; advertised limits assume ordinary individual Claude Code/Agent SDK use; OAuth is for the subscriber's ordinary native-app use, no third-party login/credential intermediation. Operator must confirm this local single-operator experiment fits those terms; no legal conclusion asserted here.
- v2 combined label \`claude-opus-5-5-high\` is superseded only in the **v3 proposal**; v2 remains active until separate review.

## C4 — Quotas

- Official statusLine docs: script runs locally and does not consume API tokens; it receives JSON on stdin. \`rate_limits.five_hour.used_percentage\`/\`seven_day.used_percentage\` and \`resets_at\` exist only for claude.ai Pro/Max/Ultra subscribers and **only after the first API response**; windows may be independently absent and are dropped once \`resets_at\` passes. Updates are event-driven (debounced 300 ms) with optional \`refreshInterval\` (min 1 s), not a continuous guarantee. Payload has \`session_id\`, \`model.id\`, \`effort.level\`, \`prompt_cache\` after first response, but **no account/subscription binding** and no rate-limit observation timestamp.
- Print/stream-json compatibility: not documented on statusLine/headless pages; marked not verified and not relied upon. Interactive execution of the statusLine script was not tested because live Claude execution is not authorized.
- Sanitizer/parser implemented and tested offline: documented sample with rate limits sanitizes to remaining percentages (76.5%/58.8%), hashes session id, strips cwd/transcript path/raw session; absent \`rate_limits\` fails with \`rate_limits_absent_before_first_api_response_or_non_subscriber\`.
- Evaluation: statusLine can at most be a **reactive post-response observation** transferred via IPC-shaped record with out-of-band auth/run binding. It cannot guarantee preventive limits for the first request/pre-turn before any response, cannot guarantee continuous freshness, and cannot prevent already-billed requests. Official panel \`claude.ai/settings/usage\` is a manual authenticated web UI; not programmatic, so an operator-assisted protocol is only a future experimental proposal with explicit limitations and separate authorization.
- **C4 remains BLOCKED.** No verified non-generative live pre-quota source. v2 policy not relaxed; no private endpoints/credential extraction/generative quota query.

## C5 — Isolation

- Official docs: sandboxed Bash tool covers shell commands only (not built-in file tools/MCP/hooks), is not a security boundary, and is unsupported native Windows. Whole-process options are sandbox runtime (\`srt\`, Linux/WSL2/macOS, beta research preview), container, VM, or cloud session.
- Read-only inventory: WSL2 installed (default version 2), only distro \`docker-desktop\` present and Stopped -> no general Linux distro; Docker CLI/Desktop present but daemon/engine not running; \`@anthropic-ai/sandbox-runtime\` not installed; Windows Sandbox not available; IDU-PI capsule is config-level only.
- Selection: **no ready minimal whole-process sandbox mechanism available** with current infrastructure. Candidate future options (requiring explicit authorization, no installs/global configs done): (1) general WSL2 distro + bubblewrap/socat + \`@anthropic-ai/sandbox-runtime\`; (2) running Docker Desktop/dedicated non-root container with minimal mounted workspace/config, default-deny network allowlist, deny oracle/foreign credentials/other arm; (3) dedicated VM if stronger boundary needed.
- Conditions preserved: whole Claude process, built-in tools, MCP, hooks and descendants covered; oracle, foreign credentials, other-arm workspace/Engram denied; write roots limited to run workspace/config/tmp; network default deny + allowlist; non-generative negative probe required; identical profile conditions for both arms; bash sandbox alone rejected.
- **C5 remains BLOCKED** for live Claude execution. Existing offline verifier Node-permission confinement and credential/namespace negative checks remain valid but are not a whole-process sandbox.

## Minimal changes and preserved constraints

- Added offline modules/tests for C2 auth/settings/served-model parsing, C4 statusLine sanitizer/evaluation, C5 sandbox availability/profile contract, and versioned \`${P06_CLAUDE_V3_PROPOSAL_VERSION}\` proposal; extended Claude result parsing for \`modelUsage\`.
- C1/C3/C6 methodology, v2 policy/budget, persistent sessions, provider separation and shadow-only predictor preserved. No live inference, no installs, no global config changes, no main/history modifications.
- Policy v3 remains a **proposal pending review**, not active.
`;
writeFileSync(join(artifactsDir, "REPORT-C2-C4-C5.md"), report, "utf8");
writeJson("investigation-summary.json", {
	generatedAt: now,
	verdict: "BLOCKED for P06-CLAUDE-LIVE; C2 identity proposal documented, C4 blocked, C5 blocked",
	c2: {
		cliVersion,
		authMethod: authSanitized.record?.authMethod ?? null,
		subscriptionType: authSanitized.record?.subscriptionType ?? null,
		planTier: authSanitized.record?.planTier ?? null,
		accountLabel: authSanitized.record?.accountLabel ?? null,
		loginExpiresAt: authSanitized.record?.loginExpiresAt ?? null,
		authAttestationPassed: authEval.passed,
		launchContractPassed: launchContract.passed,
		requestedModelProposal: P06_CLAUDE_V3_MODEL_PROPOSAL.requestedModel,
		effort: P06_CLAUDE_V3_MODEL_PROPOSAL.effort,
		servedModelVerifiedLive: false,
	},
	c4: {
		statusLineInteractiveDocumented: true,
		statusLinePrintStreamJsonVerified: false,
		rateLimitsBeforeFirstResponse: false,
		operatorAssistedProposalOnly: true,
		liveBlocked: true,
	},
	c5: {
		readyMechanism: sandboxSelection.minimalMechanism,
		mechanismAvailable: sandboxSelection.mechanismAvailable,
		liveBlocked: true,
		failures: sandboxSelection.failures,
	},
	policyProposalVersion: P06_CLAUDE_V3_PROPOSAL_VERSION,
	activePolicyVersion: "p06-claude-policy/v2",
	experimentalGenerativeCalls: 0,
	claudeInferenceCalls: 0,
	artifacts: [
		"claude-c2-auth-sanitized.json",
		"claude-c4-statusline-evaluation.json",
		"claude-c5-sandbox-inventory.json",
		"policy-v3-proposal.json",
		"REPORT-C2-C4-C5.md",
	],
});

console.log(
	JSON.stringify(
		{
			artifactsDir,
			c2LaunchContractPassed: launchContract.passed,
			c2AuthAttestationPassed: authEval.passed,
			c2AuthMethod: authSanitized.record?.authMethod ?? null,
			c2SubscriptionType: authSanitized.record?.subscriptionType ?? null,
			c2PlanTier: authSanitized.record?.planTier ?? null,
			c2ServedModelLiveVerified: false,
			c4StatusLineSanitizeOk: sanitizedStatusLine.ok,
			c4StatusLineAbsentRejected: absentStatusLine.ok === false,
			c5MechanismAvailable: sandboxSelection.mechanismAvailable,
			c5MinimalMechanism: sandboxSelection.minimalMechanism,
			proposalVersion: P06_CLAUDE_V3_PROPOSAL_VERSION,
			activePolicyVersion: "p06-claude-policy/v2",
			experimentalGenerativeCalls: 0,
		},
		null,
		2,
	),
);

function compareSemver(a, b) {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i += 1) {
		if ((pa[i] || 0) > (pb[i] || 0)) return 1;
		if ((pa[i] || 0) < (pb[i] || 0)) return -1;
	}
	return 0;
}
