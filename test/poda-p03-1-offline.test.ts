import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BackpackCompilerRegistry,
	DEFAULT_BACKPACK_COMPILER_REGISTRY,
} from "../src/poda/backpack-compiler.js";
import { planTaskBackpack } from "../src/poda/backpack-planner.js";
import { ControlledWorkerCapabilityBroker } from "../src/poda/capability-broker.js";
import { PodaController } from "../src/poda/controller.js";
import type {
	EcosystemCapabilityEntry,
	EcosystemCatalogSnapshot,
} from "../src/poda/ecosystem-catalog.js";
import {
	appendTelemetryCorrection,
	createTelemetryCorrectionRecord,
	readTelemetryCorrections,
	verifyPredictionRecordIntegrity,
	verifyTelemetryCorrectionIntegrity,
} from "../src/poda/prediction-circuit.js";
import {
	CodexRealStockExecutorAdapter,
	EXPLICIT_LIVE_AUTH_TOKEN,
	OpenCodeRealStockExecutorAdapter,
	computeSessionIncrementalTelemetry,
	type RealStockExecutorConfig,
} from "../src/poda/real-executor.js";
import type {
	PodaExecutorAdapter,
	PodaExecutorPlan,
	PodaExecutorResponse,
} from "../src/poda/types.js";
import {
	createDefaultControlPlaneAuthority,
	type ControlPlaneAuthority,
	type DirectResolverSpec,
} from "../src/idu-do.js";
import {
	DEFAULT_ADVISOR_POLICY,
	type RouteCandidate,
} from "../src/routing-advisor.js";
import type { QuotaSnapshot } from "../src/types.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../src/worker-capsule.js";

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function safeRm(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// best effort on Windows read-only auth files
	}
}

function makeEntry(
	overrides: Partial<EcosystemCapabilityEntry> &
		Pick<EcosystemCapabilityEntry, "id" | "domain" | "name" | "obligatoriness">,
): EcosystemCapabilityEntry {
	return {
		projectScopes: ["poda-test"],
		applicableHarnesses: ["*"],
		provenance: {
			sourceKind: "builtin_contract",
			sourcePathOrUri: "builtin://poda-test",
			discoveredAt: "2026-12-13T18:00:00.000Z",
			contentSha256: null,
		},
		version: "1.0.0",
		utility: {
			description: overrides.name,
			taskClasses: ["lookup", "small_edit", "multi_module", "large_impl", "architecture"],
			triggerKeywords: [],
			fileExtensions: [],
		},
		cost: {
			promptChars: 200,
			estimatedPromptTokens: 50,
			tokenEstimator: "chars_div_4",
			startupLatencyMs: 0,
			invokesModelInference: false,
			billingKind: "none",
		},
		permissions: {
			filesystem: "read_workspace",
			network: "none",
			subprocess: false,
		},
		intent: "read",
		privacy: {
			maxAllowedDataClass: "D2",
			egress: "local_only",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			credentialsExcluded: true,
		},
		trustState: "approved",
		dependencies: { requires: [], conflictsWith: [] },
		deniedForWorkers: false,
		secretRefs: [],
		...overrides,
	};
}

interface SyntheticEcosystemFixture {
	rootDir: string;
	homeDir: string;
	iduHome: string;
	workspaceDir: string;
	codexConfigPath: string;
	opencodeConfigPath: string;
	catalog: EcosystemCatalogSnapshot;
}

function buildSyntheticEcosystemFixture(): SyntheticEcosystemFixture {
	const rootDir = makeTempDir("poda-p03-1-eco-");
	const homeDir = join(rootDir, "home");
	const iduHome = join(rootDir, "idu-home");
	const workspaceDir = join(rootDir, "workspace");

	mkdirSync(join(homeDir, ".codex", "rules"), { recursive: true });
	mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
	mkdirSync(join(workspaceDir, "skills", "security-audit-practice"), { recursive: true });
	mkdirSync(join(workspaceDir, "skills", "code-explore"), { recursive: true });
	mkdirSync(join(workspaceDir, "docs"), { recursive: true });

	const codexConfigPath = join(homeDir, ".codex", "config.toml");
	writeFileSync(
		codexConfigPath,
		[
			'model = "gpt-5.3-codex"',
			"[windows]",
			'sandbox = "unelevated"',
			"[mcp_servers.codegraph]",
			'command = "codegraph"',
			'args = ["serve", "--mcp"]',
			"[mcp_servers.engram]",
			'command = "engram"',
			'args = ["mcp"]',
			"[mcp_servers.idu-pi]",
			'command = "idu-pi"',
			'args = ["mcp"]',
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		join(homeDir, ".codex", "rules", "mandatory.rules"),
		'prefix_rule(pattern=["rm", "-rf", "/"], decision="forbidden", justification="Prevent destructive root deletion")\n',
		"utf8",
	);

	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
	).toString("base64url");
	writeFileSync(
		join(homeDir, ".codex", "auth.json"),
		JSON.stringify({
			tokens: {
				access_token: `${header}.${payload}.sig`,
				refresh_token: "synthetic-refresh-token-must-be-stripped",
			},
		}),
		"utf8",
	);

	const opencodeConfigPath = join(homeDir, ".config", "opencode", "opencode.json");
	writeFileSync(
		opencodeConfigPath,
		JSON.stringify(
			{
				mcp: {
					codegraph: { type: "local", command: ["codegraph", "serve", "--mcp"] },
					engram: { type: "local", command: ["engram", "mcp"] },
					"idu-pi": { type: "local", command: ["idu-pi", "mcp"] },
				},
			},
			null,
			2,
		),
		"utf8",
	);

	const agentsMdPath = join(workspaceDir, "AGENTS.md");
	writeFileSync(
		agentsMdPath,
		[
			"<!-- poda:mandatory-safety -->",
			"## Mandatory Safety Controls",
			"Never exfiltrate secrets or bypass workspace sandbox.",
			"<!-- /poda:mandatory-safety -->",
			"",
			"<!-- gentle-ai:codegraph-guidance -->",
			"## CodeGraph Guidance",
			"Use codegraph_explore before broad grep for structural codebase questions.",
			"<!-- /gentle-ai:codegraph-guidance -->",
			"",
		].join("\n"),
		"utf8",
	);

	const unknownInstrPath = join(workspaceDir, "docs", "PROJECT_RULES.md");
	writeFileSync(
		unknownInstrPath,
		"# Project Rules (Unknown Obligatoriness)\nAlways preserve deterministic audit trails.\n",
		"utf8",
	);

	const secSkillPath = join(workspaceDir, "skills", "security-audit-practice", "SKILL.md");
	writeFileSync(
		secSkillPath,
		"# security-audit-practice\nInspect auth boundaries, injection surfaces, and verify every finding.\n",
		"utf8",
	);

	const expSkillPath = join(workspaceDir, "skills", "code-explore", "SKILL.md");
	writeFileSync(
		expSkillPath,
		"# code-explore\nMap symbols, call paths, and dependencies before proposing edits.\n",
		"utf8",
	);

	const entries: EcosystemCapabilityEntry[] = [
		makeEntry({
			id: "instruction:mandatory-safety",
			domain: "instruction",
			name: "mandatory-safety",
			obligatoriness: "mandatory",
			projectScopes: ["*"],
			provenance: {
				sourceKind: "project_file",
				sourcePathOrUri: agentsMdPath,
				discoveredAt: "2026-12-13T18:00:00.000Z",
				contentSha256: null,
			},
			privacy: {
				maxAllowedDataClass: "D3",
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				credentialsExcluded: true,
			},
			metadata: { blockTag: "poda:mandatory-safety" },
		}),
		makeEntry({
			id: "instruction:unknown-project-rules",
			domain: "instruction",
			name: "project-rules-unknown",
			obligatoriness: "unknown",
			provenance: {
				sourceKind: "project_file",
				sourcePathOrUri: unknownInstrPath,
				discoveredAt: "2026-12-13T18:00:00.000Z",
				contentSha256: null,
			},
			privacy: {
				maxAllowedDataClass: "D3",
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				credentialsExcluded: true,
			},
		}),
		makeEntry({
			id: "mcp:codegraph",
			domain: "mcp_server",
			name: "codegraph",
			obligatoriness: "conditional",
			applicableHarnesses: ["opencode", "codex"],
			provenance: {
				sourceKind: "user_harness_config",
				sourcePathOrUri: codexConfigPath,
				discoveredAt: "2026-12-13T18:00:00.000Z",
				contentSha256: null,
			},
			utility: {
				description: "Structural call-graph and symbol impact analysis via CodeGraph MCP",
				taskClasses: ["lookup", "multi_module", "architecture"],
				triggerKeywords: ["codegraph", "callers", "impact", "explore", "architecture", "dependencies"],
				fileExtensions: [".ts", ".js"],
			},
			cost: {
				promptChars: 1120,
				estimatedPromptTokens: 280,
				tokenEstimator: "chars_div_4",
				startupLatencyMs: 250,
				invokesModelInference: false,
				billingKind: "none",
			},
			dependencies: { requires: ["instruction:codegraph-guidance"], conflictsWith: [] },
		}),
		makeEntry({
			id: "instruction:codegraph-guidance",
			domain: "instruction",
			name: "codegraph-guidance",
			obligatoriness: "conditional",
			provenance: {
				sourceKind: "project_file",
				sourcePathOrUri: agentsMdPath,
				discoveredAt: "2026-12-13T18:00:00.000Z",
				contentSha256: null,
			},
			utility: {
				description: "Conditional CodeGraph usage guidance loaded only when CodeGraph is selected",
				taskClasses: ["lookup", "multi_module", "architecture"],
				triggerKeywords: ["codegraph"],
				fileExtensions: [],
			},
			metadata: { blockTag: "gentle-ai:codegraph-guidance" },
		}),
		makeEntry({
			id: "mcp:idu-pi",
			domain: "mcp_server",
			name: "idu-pi",
			obligatoriness: "optional",
			projectScopes: ["*"],
			applicableHarnesses: ["opencode", "codex"],
			provenance: {
				sourceKind: "user_harness_config",
				sourcePathOrUri: codexConfigPath,
				discoveredAt: "2026-12-13T18:00:00.000Z",
				contentSha256: null,
			},
			utility: {
				description: "IDU-PI orchestrator delegation MCP (strictly forbidden for workers)",
				taskClasses: ["architecture"],
				triggerKeywords: ["delegate", "fleet"],
				fileExtensions: [],
			},
			intent: "write",
			deniedForWorkers: true,
		}),
		makeEntry({
			id: "skill:security-audit-practice",
			domain: "skill",
			name: "security-audit-practice",
			obligatoriness: "conditional",
			provenance: {
				sourceKind: "project_file",
				sourcePathOrUri: secSkillPath,
				discoveredAt: "2026-12-13T18:00:00.000Z",
				contentSha256: null,
			},
			utility: {
				description: "Security audit hunting and independent finding verification skill",
				taskClasses: ["lookup", "multi_module", "architecture"],
				triggerKeywords: ["security", "vulnerability", "audit", "injection", "auth"],
				fileExtensions: [".ts"],
			},
			cost: {
				promptChars: 1680,
				estimatedPromptTokens: 420,
				tokenEstimator: "chars_div_4",
				startupLatencyMs: 0,
				invokesModelInference: false,
				billingKind: "none",
			},
			dependencies: { requires: ["auditor:cross-harness-review"], conflictsWith: [] },
		}),
		makeEntry({
			id: "skill:code-explore",
			domain: "skill",
			name: "code-explore",
			obligatoriness: "optional",
			provenance: {
				sourceKind: "project_file",
				sourcePathOrUri: expSkillPath,
				discoveredAt: "2026-12-13T18:00:00.000Z",
				contentSha256: null,
			},
			utility: {
				description: "Targeted codebase mapping skill for on-demand broker tests",
				taskClasses: ["lookup", "small_edit"],
				triggerKeywords: ["map-symbols-only"],
				fileExtensions: [],
			},
		}),
		makeEntry({
			id: "skill:quarantined-untrusted",
			domain: "skill",
			name: "quarantined-untrusted",
			obligatoriness: "optional",
			utility: {
				description: "Quarantined third-party skill (broker must NEVER self-approve)",
				taskClasses: ["lookup"],
				triggerKeywords: ["untrusted"],
				fileExtensions: [],
			},
			trustState: "pending_quarantine",
		}),
		makeEntry({
			id: "auditor:cross-harness-review",
			domain: "auditor_or_strategy",
			name: "cross-harness-review",
			obligatoriness: "conditional",
			utility: {
				description: "Independent cross-harness security/architecture review gate",
				taskClasses: ["multi_module", "architecture"],
				triggerKeywords: ["security", "audit", "review"],
				fileExtensions: [],
			},
			cost: {
				promptChars: 0,
				estimatedPromptTokens: 0,
				tokenEstimator: "exact",
				startupLatencyMs: 1000,
				invokesModelInference: false,
				billingKind: "none",
			},
		}),
		makeEntry({
			id: "strategy:traditional-idu-pi-orchestrator",
			domain: "auditor_or_strategy",
			name: "traditional-idu-pi-orchestrator",
			obligatoriness: "optional",
			utility: {
				description:
					"Traditional IDU-PI multi-worker orchestration with persistent sessions & coordinated Engram",
				taskClasses: ["multi_module", "large_impl", "architecture"],
				triggerKeywords: ["orchestrate", "multi-worker", "migrate", "subsystem", "architecture"],
				fileExtensions: [],
			},
			intent: "write",
		}),
		makeEntry({
			id: "methodology:direct-minimal",
			domain: "methodology",
			name: "Direct Minimal",
			obligatoriness: "optional",
			projectScopes: ["*"],
			utility: {
				description: "Direct stock execution without ceremony",
				taskClasses: ["lookup", "small_edit"],
				triggerKeywords: [],
				fileExtensions: [],
			},
			privacy: {
				maxAllowedDataClass: "D3",
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				credentialsExcluded: true,
			},
		}),
		makeEntry({
			id: "methodology:sdd",
			domain: "methodology",
			name: "Spec-Driven Development (SDD)",
			obligatoriness: "optional",
			projectScopes: ["*"],
			utility: {
				description: "Structured proposal/spec/design/verify workflow for architecture changes",
				taskClasses: ["architecture"],
				triggerKeywords: ["sdd", "openspec", "architecture"],
				fileExtensions: [],
			},
			privacy: {
				maxAllowedDataClass: "D3",
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				credentialsExcluded: true,
			},
		}),
		makeEntry({
			id: "memory:engram-readonly",
			domain: "memory",
			name: "engram-readonly",
			obligatoriness: "optional",
			applicableHarnesses: ["opencode", "codex"],
			provenance: {
				sourceKind: "user_harness_config",
				sourcePathOrUri: codexConfigPath,
				discoveredAt: "2026-12-13T18:00:00.000Z",
				contentSha256: null,
			},
			utility: {
				description: "Read-only Engram memory retrieval (orchestrator coordinates writes)",
				taskClasses: ["multi_module", "architecture"],
				triggerKeywords: ["remember", "engram", "history"],
				fileExtensions: [],
			},
		}),
	];

	const catalog: EcosystemCatalogSnapshot = {
		schemaVersion: 1,
		generatedAt: "2026-12-13T18:00:00.000Z",
		projectId: "poda-test",
		workspacePath: workspaceDir,
		catalogHashSha256: "synthetic-p03-1-catalog-hash",
		guarantees: {
			passiveOnly: true,
			autoExecuteDiscovered: false,
			autoInstallDiscovered: false,
			credentialsIndexed: false,
			unknownObligatorinessAutoPruned: false,
		},
		entries,
		skippedCredentialPaths: [],
		warnings: [],
	};

	return {
		rootDir,
		homeDir,
		iduHome,
		workspaceDir,
		codexConfigPath,
		opencodeConfigPath,
		catalog,
	};
}

function makeControlPlaneAuthority(
	overrides?: Partial<ControlPlaneAuthority>,
): ControlPlaneAuthority {
	const base = createDefaultControlPlaneAuthority({
		projectId: "poda-test",
		floorDataClass: overrides?.floorDataClass ?? "D0",
		maxAllowedIntent: overrides?.maxAllowedIntent ?? "write",
		policy: {
			...DEFAULT_ADVISOR_POLICY,
			policyVersion: "p03.1-offline-v1",
			maxMeteredSpendUsd: 0.05,
			maxLatencyMs: 60_000,
			requireZdrForPrivate: true,
			mandatoryControls: ["independent_verifier"],
		},
	});
	return {
		...base,
		autoEscalateDataFloorFromQuery: false,
		...overrides,
	};
}

function makeOverhead() {
	return {
		startupMs: 0,
		startupUsdEq: 0,
		sessionSwitchUsdEq: 0,
		cacheLossUsdEq: 0,
		toolSurfaceUsdEq: 0,
		classificationUsdEq: 0,
		auditAndReviewUsdEq: 0,
		expectedReworkUsdEq: 0,
		coordinationIncludedInParentTelemetry: true,
	};
}

function makeRouteCandidates(): RouteCandidate[] {
	return [
		{
			candidateId: "r0:git-status",
			label: "r0:git-status",
			routeClass: "R0_DIRECT_TOOL",
			mechanism: "local_cli",
			harness: null,
			model: null,
			billingKind: "none",
			permissions: "read-only",
			capsuleIsolation: "not_applicable",
			privacy: {
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "local-os",
				effectiveAccount: null,
				effectiveEndpoint: null,
				noFallbackToUnapproved: true,
			},
			tools: [
				{
					name: "git-status",
					egress: "local_only",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveEndpoint: null,
				},
			],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				quotaDeltaByAccount: {},
				latencyMs: 30,
				overhead: makeOverhead(),
			},
			quality: {
				sampleSize: 15,
				verifiedPasses: 15,
				verifiedFailures: 0,
				meanDefects: 0,
				reworkRate: 0,
			},
		},
		{
			candidateId: "r1:opencode-stock",
			label: "r1:opencode-stock",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "opencode",
			model: "opencode/big-pickle",
			billingKind: "free",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "opencode",
				effectiveAccount: "opencode-free",
				effectiveEndpoint: "https://opencode.ai/zen/v1",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0.01,
				quotaDeltaByAccount: {},
				latencyMs: 12_000,
				overhead: makeOverhead(),
			},
			quality: {
				sampleSize: 15,
				verifiedPasses: 14,
				verifiedFailures: 1,
				meanDefects: 0.06,
				reworkRate: 0.06,
			},
		},
		{
			candidateId: "r1:codex-isolated",
			label: "r1:codex-isolated",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "codex",
			model: "gpt-5.3-codex",
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "stock_with_residuals",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "openai",
				effectiveAccount: "chatgpt-pro",
				effectiveEndpoint: "https://chatgpt.com/backend-api/codex",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0.04,
				quotaDeltaByAccount: {},
				latencyMs: 18_000,
				overhead: makeOverhead(),
			},
			quality: {
				sampleSize: 10,
				verifiedPasses: 10,
				verifiedFailures: 0,
				meanDefects: 0,
				reworkRate: 0.05,
			},
		},
		{
			candidateId: "r2:idu-pi-traditional",
			label: "r2:idu-pi-traditional",
			routeClass: "R2_COMPOSITE_DELEGATE",
			mechanism: "delegated_stock_and_verify",
			harness: "codex",
			model: "gpt-5.3-codex",
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "stock_with_residuals",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "openai",
				effectiveAccount: "chatgpt-pro",
				effectiveEndpoint: "https://chatgpt.com/backend-api/codex",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0.09,
				quotaDeltaByAccount: {},
				latencyMs: 35_000,
				overhead: makeOverhead(),
			},
			quality: {
				sampleSize: 10,
				verifiedPasses: 10,
				verifiedFailures: 0,
				meanDefects: 0,
				reworkRate: 0.02,
			},
		},
	];
}

function createCompilingDryRunExecutor(params: {
	harness: "opencode" | "codex";
	homeDir: string;
	iduHome: string;
	usedCapabilityIds?: string[];
	onCompiled?: (
		plan: PodaExecutorPlan,
		deliveredIds: string[],
		capsuleDir: string | null,
		ocConfigDir: string | null,
	) => void;
}): PodaExecutorAdapter {
	let seq = 0;
	return {
		adapterId: `sim-compiler:${params.harness}`,
		harness: params.harness,
		cliVersion: params.harness === "codex" ? "0.118.0" : "1.3.2",
		dryRunSafe: true,
		canApproveSecurity: false,
		async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
			seq += 1;
			let deliveredBackpack = null;
			if (plan.plannedBackpack && plan.ecosystemCatalog) {
				const compiled = DEFAULT_BACKPACK_COMPILER_REGISTRY.compile({
					harness: params.harness,
					runId: `p03-1-sim-${seq}`,
					sessionId: plan.sessionId,
					plan: plan.plannedBackpack,
					catalog: plan.ecosystemCatalog,
					homeDir: params.homeDir,
					iduHome: params.iduHome,
					codexCapsuleProfile: params.harness === "codex" ? "isolated_codex_home" : undefined,
					requireCodexHomeOutsideTemp: false,
					requireCodexAuthLink: false,
					preserveForResume: false,
				});
				deliveredBackpack = compiled.deliveredReport;
				params.onCompiled?.(
					plan,
					compiled.deliveredReport.deliveredCapabilityIds,
					compiled.capsule.capsuleDir ?? null,
					compiled.capsule.envOverrides.OPENCODE_CONFIG ?? null,
				);
				if (compiled.capsule.capsuleDir) {
					cleanupWorkerCapsule(compiled.capsule.capsuleDir, params.iduHome);
				}
			}

			return {
				ok: true,
				provenance: "simulated_adapter",
				nativeSessionId:
					plan.nativeSessionId ??
					(params.harness === "codex"
						? `019d7073-98af-7652-8643-92a50f06f45${seq}`
						: `ses_p031_sim_${seq}`),
				summary: `Simulated ${params.harness} run (resumed=${plan.resumed}, allowedMcps=${plan.allowedMcps.join(",") || "none"})`,
				changedFiles:
					plan.routeClass === "R1_SINGLE_EXECUTOR" ? ["src/example.ts"] : ["src/arch.ts"],
				commitRef: null,
				observedCacheWarmth: plan.resumed ? "observed_warm" : "unknown",
				observedCacheReuseRatio: plan.resumed ? 0.92 : null,
				cacheReuseDenominatorKind:
					params.harness === "codex" ? "codex_inclusive" : "opencode_additive",
				observedPrefixTokens: 4_000,
				observedCacheReadTokens: plan.resumed ? 3_680 : null,
				observedCacheWriteTokens: null,
				observedInputTokens: 4_000,
				observedOutputTokens: 250,
				observedReasoningTokens: null,
				observedGrossTokens: 4_250,
				observedNewTokens: plan.resumed ? 570 : 4_250,
				capsuleIsolation: params.harness === "opencode" ? "certified" : "stock_with_residuals",
				deliveredBackpack,
				verifiedUsedCapabilityIds: params.usedCapabilityIds,
				agentProcessesStarted: 0,
				streamStepEventsObserved: 0,
				observedModelInferences: 0,
				inferenceCountSemantics: "simulated_only",
				meteredCostUsd: 0,
				additionalMonetarySpendUsd: 0,
				apiEquivalentUsd: 0,
				latencyMs: 12,
			};
		},
	};
}

test("P03.1 Cumulative-resume replay matches exact P02.1.3 deltas (54,448 + 37,058 = 91,506 gross, 13,170 new, 8 calls) and fails closed on identity/monotonicity violations", () => {
	const sessionId = "019d7073-98af-7652-8643-92a50f06f458";

	const step2 = computeSessionIncrementalTelemetry({
		harness: "codex",
		nativeSessionId: sessionId,
		priorSnapshot: null,
		observedTokens: {
			inputTokens: 53_940,
			cacheReadTokens: 42_496,
			cacheWriteTokens: null,
			outputTokens: 508,
			reasoningTokens: null,
			totalTokens: 54_448,
		},
		observedModelCalls: 5,
		isResumed: false,
		capturedAt: "2026-12-13T17:29:45.000Z",
	});

	assert.equal(step2.isResumedCumulativeDelta, false);
	assert.equal(step2.monotonicityViolation, false);
	assert.equal(step2.incrementalGrossTokens, 54_448);
	assert.equal(step2.incrementalNewTokens, 11_952);
	assert.equal(step2.incrementalModelCalls, 5);

	const mockPerCall = [
		...Array.from({ length: 5 }, (_, i) => ({
			callIndex: i + 1,
			timestamp: null,
			inputTokens: 10_000,
			cachedInputTokens: 8_000,
			uncachedInputTokens: 2_000,
			cacheWriteInputTokens: null,
			outputTokens: 100,
			reasoningOutputTokens: null,
			cacheReuseRatio: 0.8,
			observedInputDeltaFromPreviousCall: null,
			cumulativeInputTokensAfterCall: null,
			cumulativeOutputTokensAfterCall: null,
		})),
		{
			callIndex: 6,
			timestamp: "2026-12-13T17:29:56.000Z",
			inputTokens: 11_749,
			cachedInputTokens: 11_648,
			uncachedInputTokens: 101,
			cacheWriteInputTokens: null,
			outputTokens: 80,
			reasoningOutputTokens: null,
			cacheReuseRatio: 0.9914,
			observedInputDeltaFromPreviousCall: 210,
			cumulativeInputTokensAfterCall: 65_689,
			cumulativeOutputTokensAfterCall: 588,
		},
	];

	const step3 = computeSessionIncrementalTelemetry({
		harness: "codex",
		nativeSessionId: sessionId,
		priorSnapshot: step2.updatedSnapshot,
		observedTokens: {
			inputTokens: 90_757,
			cacheReadTokens: 78_336,
			cacheWriteTokens: null,
			outputTokens: 749,
			reasoningTokens: null,
			totalTokens: 91_506,
		},
		observedModelCalls: 8,
		rolloutTelemetry: {
			provenance: "codex_local_rollout_jsonl",
			sessionId,
			cliVersion: "0.118.0",
			rolloutFileFound: true,
			internalModelCallsObserved: 8,
			internalModelCallsCertainty: "rollout_exact",
			perCallTokens: mockPerCall,
			aggregatedTokens: {
				inputTokens: 90_757,
				cachedInputTokens: 78_336,
				uncachedInputTokens: 12_421,
				cacheWriteInputTokens: null,
				outputTokens: 749,
				reasoningOutputTokens: null,
				grossTokens: 91_506,
				newTokens: 13_170,
				aggregateCacheReuseRatio: 0.8631,
				semantics: "codex_inclusive",
			},
			firstCallCacheReuseRatio: 0,
			firstCallCacheCertainty: "rollout_exact",
			effectivePolicies: {
				sandboxPolicy: "workspace-write",
				approvalPolicy: "never",
				model: "gpt-5.3-codex",
				effort: "medium",
				observedServiceTier: "fast",
				certainty: "rollout_exact",
				source: "codex_rollout_turn_context",
			},
			effectiveContext: {
				totalPreambleChars: 19_470,
				userTaskPromptChars: 420,
				taskPromptShareRatio: 0.0211,
				loadedAgentsMdChars: 0,
				loadedSkillsInstructionsChars: 0,
				loadedSkillRefsCount: 0,
				loadedIduPiFleetInstructions: false,
				loadedEngramInstructions: false,
				codexAppsObservedInOutputs: false,
				certainty: "rollout_observed_structural",
				rawContentStored: false,
			},
			rateLimitsTimeline: [],
			notes: [],
		},
		isResumed: true,
		capturedAt: "2026-12-13T17:30:02.000Z",
	});

	assert.equal(step3.isResumedCumulativeDelta, true);
	assert.equal(step3.identityMatched, true);
	assert.equal(step3.monotonicityViolation, false);
	assert.equal(step3.incrementalGrossTokens, 37_058);
	assert.equal(step3.incrementalNewTokens, 1_218);
	assert.equal(step3.incrementalModelCalls, 3);
	assert.equal(step3.firstStepOfTurnCacheReuseRatio, 0.9914);
	assert.equal((step2.incrementalGrossTokens ?? 0) + (step3.incrementalGrossTokens ?? 0), 91_506);
	assert.equal((step2.incrementalNewTokens ?? 0) + (step3.incrementalNewTokens ?? 0), 13_170);
	assert.equal((step2.incrementalModelCalls ?? 0) + (step3.incrementalModelCalls ?? 0), 8);

	// Fail closed on identity mismatch
	const mismatch = computeSessionIncrementalTelemetry({
		harness: "codex",
		nativeSessionId: "019d7073-98af-7652-8643-000000000000",
		priorSnapshot: step2.updatedSnapshot,
		observedTokens: {
			inputTokens: 90_757,
			cacheReadTokens: 78_336,
			cacheWriteTokens: null,
			outputTokens: 749,
			reasoningTokens: null,
			totalTokens: 91_506,
		},
		observedModelCalls: 8,
		isResumed: true,
	});
	assert.equal(mismatch.identityMatched, false);
	assert.equal(mismatch.monotonicityViolation, true);
	assert.equal(mismatch.incrementalGrossTokens, null);

	// Fail closed on counter regression
	const regressed = computeSessionIncrementalTelemetry({
		harness: "codex",
		nativeSessionId: sessionId,
		priorSnapshot: step2.updatedSnapshot,
		observedTokens: {
			inputTokens: 40_000,
			cacheReadTokens: 30_000,
			cacheWriteTokens: null,
			outputTokens: 400,
			reasoningTokens: null,
			totalTokens: 40_400,
		},
		observedModelCalls: 4,
		isResumed: true,
	});
	assert.equal(regressed.monotonicityViolation, true);
	assert.equal(regressed.incrementalGrossTokens, null);
	assert.equal(regressed.incrementalModelCalls, null);
});

test("P03.1 CodexRealStockExecutorAdapter persists zero-double-count incremental budget across restart + append-only TelemetryCorrectionRecord preserves original JSONL untouched", async () => {
	const eco = buildSyntheticEcosystemFixture();
	try {
		const ledgerPath = join(eco.rootDir, "p02-1-3-replay.live-budget.json");
		const sessionId = "019d7073-98af-7652-8643-92a50f06f458";

		const quotaSnap = (rem5h: number): QuotaSnapshot => ({
			harness: "codex",
			source: "oauth_api",
			billingModel: "subscription",
			plan: "pro",
			capturedAt: "2026-12-13T18:00:00.000Z",
			stale: false,
			unknownReason: null,
			meters: {
				plan: {
					id: "plan",
					label: "Plan",
					windows: {
						"5h": {
							remainingPercent: rem5h,
							resetsAt: "2026-12-13T23:00:00.000Z",
							resetsInSeconds: 18_000,
							windowSeconds: 18_000,
						},
						week: {
							remainingPercent: 95,
							resetsAt: "2026-12-20T18:00:00.000Z",
							resetsInSeconds: 604_800,
							windowSeconds: 604_800,
						},
					},
				},
			},
		});

		let qIdx = 0;
		const qSeq = [quotaSnap(98), quotaSnap(96), quotaSnap(96), quotaSnap(96)];

		const makeCfg = (mockScriptBody: string): Omit<RealStockExecutorConfig, "harness"> => {
			const scriptPath = join(eco.rootDir, `mock-codex-${qIdx}-${Date.now()}.mjs`);
			writeFileSync(scriptPath, mockScriptBody, "utf8");
			return {
				cliVersion: "0.118.0",
				workspacePath: eco.workspaceDir,
				homeDir: eco.homeDir,
				iduHome: eco.iduHome,
				budgetLedgerPath: ledgerPath,
				dataClass: "D0",
				quotaKnown: true,
				quotaReader: async () => qSeq[Math.min(qIdx++, qSeq.length - 1)],
				nowMsFn: () => Date.parse("2026-12-13T18:00:05.000Z"),
				codexCapsuleProfile: "isolated_codex_home",
				requireCodexHomeOutsideTemp: false,
				requireCodexAuthLink: false,
				modelAttestation: {
					harness: "codex",
					model: "gpt-5.3-codex",
					effort: "medium",
					serviceTier: "fast",
					provider: "openai",
					account: "chatgpt-pro",
					endpoint: "https://chatgpt.com/backend-api/codex",
					billingKind: "subscription",
					tariffVerifiedAt: "2026-12-13T18:00:00Z",
					attestationSource: "operator_verified_preflight",
					preflightEvidenceRef: "offline-replay",
					noFallbackToUnapproved: true,
					disallowPaidFallback: true,
					internalDataTiersNotContractualProof: true,
				},
				preventiveLimits: {
					allowLiveExecution: true,
					liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
					allowedDataClasses: ["D0"],
					maxProcessesTotal: 2,
					maxCumulativeTokensTotal: 120_000,
					maxCumulativeNewTokensTotal: 30_000,
					maxCumulativeStreamStepEvents: 10,
					maxCumulativeWallClockMs: 120_000,
					reactiveMaxMeteredUsd: 0.05,
					providerBillingCapGuaranteed: false,
					requirePureStockS0: true,
					unknownQuotaException: null,
					quotaBudget: {
						reserve5hPct: 20,
						reserveWeeklyPct: 25,
						maxExperiment5hPp: 5,
						maxExperimentWeeklyPp: 2,
						conservativeEstimated5hPpPerTurn: 1,
						conservativeEstimatedWeeklyPpPerTurn: 0.5,
					},
				},
				reactiveLimits: {
					maxStreamStepEventsPerTurn: 6,
					maxTotalTokensPerTurn: 80_000,
					maxNewTokensPerTurn: 20_000,
					maxWallClockMs: 30_000,
					maxObservedMeteredUsd: 0.05,
				},
				testCommandOverride: { command: process.execPath, args: [scriptPath] },
			};
		};

		const identity = {
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			accountKey: "chatgpt-pro",
			model: "gpt-5.3-codex",
			effort: "medium",
			serviceTier: "fast",
			harness: "codex",
			cliVersion: "0.118.0",
			toolConfigHash: "t0",
			effectivePolicyHash: "p0",
			capsuleIsolation: "stock_with_residuals" as const,
			fingerprintSha256: "fp-replay",
		};

		const adapter1 = new CodexRealStockExecutorAdapter(
			makeCfg(
				[
					`console.log(JSON.stringify({ type: "thread.started", thread_id: "${sessionId}" }));`,
					`console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 53940, cached_input_tokens: 42496, output_tokens: 508 } }));`,
				].join("\n"),
			),
		);
		const res1 = await adapter1.execute({
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			mediation: "none",
			sessionId: "poda-s-replay",
			nativeSessionId: null,
			resumed: false,
			parentSessionId: null,
			identity,
			prompt: "Step 2 replay",
			absenceCatchup: null,
			allowedMcps: [],
			dryRun: false,
		});
		assert.equal(res1.ok, true);
		assert.equal(res1.observedGrossTokens, 54_448);
		assert.equal(res1.observedNewTokens, 11_952);

		// Simulate controller restart + resumed Codex turn emitting session-cumulative 91,506 (>80k per-turn cap):
		// incremental delta = 37,058 (<80k cap) and cumulative ledger = 91,506 (NEVER double-counted 145,954!)
		const adapter2 = new CodexRealStockExecutorAdapter(
			makeCfg(
				[
					`console.log(JSON.stringify({ type: "thread.started", thread_id: "${sessionId}" }));`,
					`console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 90757, cached_input_tokens: 78336, output_tokens: 749 } }));`,
				].join("\n"),
			),
		);
		const res2 = await adapter2.execute({
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "existing_session",
			mediation: "none",
			sessionId: "poda-s-replay",
			nativeSessionId: sessionId,
			resumed: true,
			parentSessionId: null,
			identity,
			prompt: "Step 3 resume replay",
			absenceCatchup: null,
			allowedMcps: [],
			dryRun: false,
		});
		assert.equal(res2.ok, true);
		assert.equal(res2.observedGrossTokens, 37_058);
		assert.equal(res2.observedNewTokens, 1_218);

		const finalBudget = adapter2.getCumulativeUsage();
		assert.equal(finalBudget.totalTokensObserved, 91_506);
		assert.equal(finalBudget.newTokensObserved, 13_170);
		assert.equal(adapter2.auditLog[0]?.resumedCumulativeDeltaApplied, true);

		adapter1.cleanupAllPreservedCapsules();
		adapter2.cleanupAllPreservedCapsules();

		// Append-only TelemetryCorrectionRecord preserves original P02.1.3 historical JSONL untouched
		const originalHistoricalFile = join(eco.rootDir, "p02-1-3-original-experience.jsonl");
		writeFileSync(
			originalHistoricalFile,
			`${JSON.stringify({ runId: "p02.1.3-b685f78-20261213-142848", rawSumGrossTokens: 145_954 })}\n`,
			"utf8",
		);
		const hashBefore = sha256File(originalHistoricalFile);

		const correctionsPath = join(eco.rootDir, "telemetry-corrections.jsonl");
		const correction = createTelemetryCorrectionRecord({
			targetRunId: "p02.1.3-b685f78-20261213-142848",
			targetExperienceIds: ["exp-p02-1-3-step2", "exp-p02-1-3-step3"],
			harness: "codex",
			nativeSessionId: sessionId,
			correctionReason:
				"Codex exec resume emits session-cumulative turn.completed totals; subtract Step 2 baseline (54,448) from Step 3 raw cumulative (91,506).",
			provenance: "p02.1.3_rollout_and_turn_completed_verified_replay",
			originalReported: {
				cumulativeGrossTokens: 145_954,
				cumulativeNewTokens: 25_122,
				internalInferences: 13,
			},
			correctedValues: {
				turnBreakdowns: [
					{
						stepLabel: "Step 2",
						incrementalGrossTokens: 54_448,
						incrementalNewTokens: 11_952,
						incrementalModelCalls: 5,
					},
					{
						stepLabel: "Step 3",
						incrementalGrossTokens: 37_058,
						incrementalNewTokens: 1_218,
						incrementalModelCalls: 3,
					},
				],
				cumulativeGrossTokens: 91_506,
				cumulativeNewTokens: 13_170,
				internalInferences: 8,
			},
		});
		assert.equal(correction.originalRecordsPreservedUntouched, true);
		assert.equal(verifyTelemetryCorrectionIntegrity(correction), true);

		appendTelemetryCorrection(correctionsPath, correction);
		const loadedCorr = readTelemetryCorrections(correctionsPath);
		assert.equal(loadedCorr.corruptedLines, 0);
		assert.equal(loadedCorr.records.length, 1);
		assert.equal(loadedCorr.records[0].correctedValues.cumulativeGrossTokens, 91_506);
		assert.equal(loadedCorr.records[0].correctedValues.cumulativeNewTokens, 13_170);
		assert.equal(loadedCorr.records[0].correctedValues.internalInferences, 8);
		assert.equal(sha256File(originalHistoricalFile), hashBefore);
	} finally {
		safeRm(eco.rootDir);
	}
});

test("P03.1 Dynamic Backpack Compilation materializes minimal OpenCode & Codex capsules on disk without modifying global configs and registers extensible CLI contracts", async () => {
	const eco = buildSyntheticEcosystemFixture();
	try {
		const codexGlobalHashBefore = sha256File(eco.codexConfigPath);
		const ocGlobalHashBefore = sha256File(eco.opencodeConfigPath);

		const plan = await planTaskBackpack({
			taskId: "compile-codegraph-check",
			projectId: "poda-test",
			prompt: "Explore callers and architecture dependencies with codegraph",
			taskClass: "lookup",
			effectiveDataClass: "D0",
			effectiveIntent: "read",
			targetHarness: "codex",
			isWorkerExecution: true,
			catalog: eco.catalog,
		});

		const selectedIds = plan.selected.map((s) => s.id);
		assert.ok(selectedIds.includes("mcp:codegraph"));
		assert.ok(selectedIds.includes("instruction:codegraph-guidance"));
		assert.ok(selectedIds.includes("instruction:mandatory-safety"));
		assert.ok(selectedIds.includes("instruction:unknown-project-rules"));
		assert.ok(!selectedIds.includes("mcp:idu-pi"));
		assert.ok(!selectedIds.includes("memory:engram-readonly"));

		// Concrete Codex compilation (`isolated_codex_home`)
		const compiledCodex = DEFAULT_BACKPACK_COMPILER_REGISTRY.compile({
			harness: "codex",
			runId: "test-codex-compile",
			sessionId: "sess-codex-compile",
			plan,
			catalog: eco.catalog,
			homeDir: eco.homeDir,
			iduHome: eco.iduHome,
			codexCapsuleProfile: "isolated_codex_home",
			requireCodexHomeOutsideTemp: false,
			requireCodexAuthLink: false,
			preserveForResume: false,
		});
		assert.equal(compiledCodex.globalConfigUntouched, true);
		assert.equal(compiledCodex.deliveredReport.deliveredMatchesPlan, true);
		assert.ok(compiledCodex.capsule.capsuleDir);

		const matConfigToml = readFileSync(join(compiledCodex.capsule.capsuleDir!, "config.toml"), "utf8");
		assert.ok(matConfigToml.includes("[mcp_servers.codegraph]"));
		assert.ok(!matConfigToml.includes("[mcp_servers.idu-pi]"));
		assert.ok(!matConfigToml.includes("[mcp_servers.engram]"));
		assert.equal(
			existsSync(join(compiledCodex.capsule.capsuleDir!, "rules", "mandatory-restrictive.rules")),
			true,
		);

		const matAgentsMd = readFileSync(compiledCodex.materializedFiles.instructionsFile!, "utf8");
		assert.ok(matAgentsMd.includes("poda-backpack-item: instruction:mandatory-safety"));
		assert.ok(matAgentsMd.includes("poda-backpack-item: instruction:unknown-project-rules"));
		assert.ok(matAgentsMd.includes("poda-backpack-item: instruction:codegraph-guidance"));
		cleanupWorkerCapsule(compiledCodex.capsule.capsuleDir!, eco.iduHome);

		// Concrete OpenCode compilation (`OPENCODE_CONFIG_DIR`)
		const ocPlan = await planTaskBackpack({
			taskId: "compile-oc-check",
			projectId: "poda-test",
			prompt: "Explore callers and architecture dependencies with codegraph",
			taskClass: "lookup",
			effectiveDataClass: "D0",
			effectiveIntent: "read",
			targetHarness: "opencode",
			isWorkerExecution: true,
			catalog: eco.catalog,
		});
		const compiledOc = DEFAULT_BACKPACK_COMPILER_REGISTRY.compile({
			harness: "opencode",
			runId: "test-oc-compile",
			sessionId: "sess-oc-compile",
			plan: ocPlan,
			catalog: eco.catalog,
			homeDir: eco.homeDir,
			iduHome: eco.iduHome,
		});
		assert.equal(compiledOc.deliveredReport.deliveredMatchesPlan, true);
		const ocCfgPath = compiledOc.capsule.envOverrides.OPENCODE_CONFIG!;
		const matOcJson = JSON.parse(readFileSync(ocCfgPath, "utf8")) as {
			mcp?: { servers?: Record<string, unknown> };
			instructions?: string[];
		};
		assert.deepEqual(Object.keys(matOcJson.mcp?.servers ?? {}), ["codegraph"]);
		assert.equal(matOcJson.instructions?.[0], compiledOc.materializedFiles.instructionsFile);
		cleanupWorkerCapsule(compiledOc.capsule.capsuleDir!, eco.iduHome);

		// Global user files remain byte-for-byte untouched
		assert.equal(sha256File(eco.codexConfigPath), codexGlobalHashBefore);
		assert.equal(sha256File(eco.opencodeConfigPath), ocGlobalHashBefore);

		// Extensible CLI contracts registered
		const byHarness = new Map(
			DEFAULT_BACKPACK_COMPILER_REGISTRY.listRegisteredHarnesses().map((r) => [
				r.harness,
				r.implemented,
			]),
		);
		assert.equal(byHarness.get("opencode"), true);
		assert.equal(byHarness.get("codex"), true);
		assert.equal(byHarness.get("pi"), false);
		assert.equal(byHarness.get("claude"), false);
		assert.equal(byHarness.get("gentle-shell"), false);
		assert.equal(byHarness.get("antigravity"), false);

		const customRegistry = new BackpackCompilerRegistry();
		assert.equal(customRegistry.get("pi")?.implemented, false);

		// Atomic mandatory-restrictive.rules refresh across resumed Codex session:
		// idempotent when unchanged, atomic rename when updated, read-only restored, zero leftover .tmp files.
		const cap1 = prepareWorkerCapsule({
			harness: "codex",
			runId: "atomic-rules-1",
			allowedMcps: [],
			homeDir: eco.homeDir,
			iduHome: eco.iduHome,
			codexCapsuleProfile: "isolated_codex_home",
			codexCapsuleSessionKey: "atomic-rules-sess",
			requireCodexHomeOutsideTemp: false,
			requireCodexAuthLink: false,
			preserveForResume: true,
		});
		const rulesDir = join(cap1.capsuleDir!, "rules");
		const rulesFile = join(rulesDir, "mandatory-restrictive.rules");
		assert.equal(existsSync(rulesFile), true);
		const mtime1 = statSync(rulesFile).mtimeMs;

		// Turn 2 (unchanged rules): idempotent fast-path, read-only intact, no .tmp files
		prepareWorkerCapsule({
			harness: "codex",
			runId: "atomic-rules-2",
			allowedMcps: [],
			homeDir: eco.homeDir,
			iduHome: eco.iduHome,
			codexCapsuleProfile: "isolated_codex_home",
			codexCapsuleSessionKey: "atomic-rules-sess",
			requireCodexHomeOutsideTemp: false,
			requireCodexAuthLink: false,
			preserveForResume: true,
		});
		assert.equal(statSync(rulesFile).mtimeMs, mtime1);
		assert.equal((statSync(rulesFile).mode & 0o222), 0);
		assert.deepEqual(readdirSync(rulesDir), ["mandatory-restrictive.rules"]);

		// Turn 3 (new restrictive rule added): atomic swap updates content, restores read-only, leaves 0 .tmp files
		writeFileSync(
			join(eco.homeDir, ".codex", "rules", "mandatory.rules"),
			[
				'prefix_rule(pattern=["rm", "-rf", "/"], decision="forbidden", justification="Prevent destructive root deletion")',
				'prefix_rule(pattern=["git", "push", "--force"], decision="forbidden", justification="No force push")',
				"",
			].join("\n"),
			"utf8",
		);
		prepareWorkerCapsule({
			harness: "codex",
			runId: "atomic-rules-3",
			allowedMcps: [],
			homeDir: eco.homeDir,
			iduHome: eco.iduHome,
			codexCapsuleProfile: "isolated_codex_home",
			codexCapsuleSessionKey: "atomic-rules-sess",
			requireCodexHomeOutsideTemp: false,
			requireCodexAuthLink: false,
			preserveForResume: true,
		});
		const updatedRules = readFileSync(rulesFile, "utf8");
		assert.ok(updatedRules.includes("Prevent destructive root deletion"));
		assert.ok(updatedRules.includes("No force push"));
		assert.equal((statSync(rulesFile).mode & 0o222), 0);
		assert.deepEqual(readdirSync(rulesDir), ["mandatory-restrictive.rules"]);
		cleanupWorkerCapsule(cap1.capsuleDir!, eco.iduHome);
	} finally {
		safeRm(eco.rootDir);
	}
});

test("P03.1 Acceptance Cases A-H: R0, minimal stock edit, CodeGraph exploration, security audit, R2 orchestrator, optional broker, session reuse/refusal, and privacy/budget abstention + delayed defect", async () => {
	const eco = buildSyntheticEcosystemFixture();
	try {
		// ------------------------------------------------------------------
		// CASE A: Deterministic R0 task without model + pre-launch PredictionRecord
		// ------------------------------------------------------------------
		const directResolver: DirectResolverSpec = {
			id: "r0:git-status-check",
			description: "Deterministic local git status check",
			intent: "read",
			idempotent: true,
			endpointPolicy: {
				name: "git-status",
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveEndpoint: null,
			},
			matches: (q) => q.toLowerCase().includes("git status"),
			execute: async () => ({ clean: true, branch: "feat/issue-795-stock-capsule" }),
		};
		const ctrlA = new PodaController({
			conversationId: "case-a",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: join(eco.rootDir, "state-a"),
			dryRun: true,
			authority: makeControlPlaneAuthority(),
			directResolvers: [directResolver],
			executors: {
				opencode: createCompilingDryRunExecutor({
					harness: "opencode",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
				}),
				codex: createCompilingDryRunExecutor({
					harness: "codex",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
				}),
			},
			ecosystemCatalog: eco.catalog,
		});

		const turnA = await ctrlA.handleTurn({
			taskId: "case-a-r0",
			prompt: "Check git status of workspace",
			taskClass: "lookup",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: true,
			candidates: makeRouteCandidates(),
			zeroOptionalComponents: true,
		});
		assert.equal(turnA.route.recommendedRoute, "R0_DIRECT_TOOL");
		assert.equal(turnA.inferenceTelemetry.deterministicToolProcesses, 1);
		assert.equal(turnA.inferenceTelemetry.agentProcessesStarted, 0);
		assert.equal(turnA.inferenceTelemetry.totalModelInferences, 0);
		assert.ok(turnA.predictionId);
		const predsA = ctrlA.readPredictions();
		const devsA = ctrlA.readPredictionDeviations();
		assert.equal(predsA.records.length, 1);
		assert.equal(verifyPredictionRecordIntegrity(predsA.records[0]), true);
		assert.equal(predsA.records[0].evidenceSufficientForNumericEstimates, false);
		assert.equal(predsA.records[0].estimates.grossTokens, null);
		assert.equal(devsA.records.length, 1);
		assert.equal(devsA.records[0].predictionId, turnA.predictionId);
		assert.equal(devsA.records[0].experienceId, turnA.experienceId);

		// ------------------------------------------------------------------
		// CASE B: Simple edit with stock executor & minimal backpack (0 optional MCPs)
		// ------------------------------------------------------------------
		let observedCapsuleMcps: string[] = [];
		const ctrlB = new PodaController({
			conversationId: "case-b",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: join(eco.rootDir, "state-b"),
			dryRun: true,
			authority: makeControlPlaneAuthority(),
			executors: {
				opencode: createCompilingDryRunExecutor({
					harness: "opencode",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
					onCompiled: (_plan, _delivered, _capsuleDir, ocConfigPath) => {
						const oc = JSON.parse(readFileSync(ocConfigPath!, "utf8")) as {
							mcp?: { servers?: Record<string, unknown> };
						};
						observedCapsuleMcps = Object.keys(oc.mcp?.servers ?? {});
					},
				}),
			},
			ecosystemCatalog: eco.catalog,
		});
		const turnB = await ctrlB.handleTurn({
			taskId: "case-b-simple-edit",
			prompt: "Fix typo in formatDuration helper",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [makeRouteCandidates()[1]],
			zeroOptionalComponents: true,
		});
		assert.equal(turnB.route.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.deepEqual(observedCapsuleMcps, []);
		assert.equal(turnB.deliveredBackpack?.deliveredMatchesPlan, true);
		const selB = turnB.plannedBackpack!.selected.map((s) => s.id);
		assert.ok(selB.includes("instruction:mandatory-safety"));
		assert.ok(selB.includes("instruction:unknown-project-rules"));
		assert.ok(!selB.includes("mcp:codegraph"));
		assert.ok(!selB.includes("skill:security-audit-practice"));

		// ------------------------------------------------------------------
		// CASE C: Code exploration selects CodeGraph MCP + conditional codegraph-guidance
		// ------------------------------------------------------------------
		let materializedToml = "";
		let materializedAgents = "";
		const ctrlC = new PodaController({
			conversationId: "case-c",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: join(eco.rootDir, "state-c"),
			dryRun: true,
			authority: makeControlPlaneAuthority(),
			executors: {
				codex: createCompilingDryRunExecutor({
					harness: "codex",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
					usedCapabilityIds: ["mcp:codegraph", "instruction:codegraph-guidance"],
					onCompiled: (_plan, _delivered, capsuleDir) => {
						materializedToml = readFileSync(join(capsuleDir!, "config.toml"), "utf8");
						materializedAgents = readFileSync(join(capsuleDir!, "AGENTS.md"), "utf8");
					},
				}),
			},
			ecosystemCatalog: eco.catalog,
		});
		const turnC = await ctrlC.handleTurn({
			taskId: "case-c-explore",
			prompt: "Explore callers and impact analysis using codegraph before changing module dependencies",
			taskClass: "lookup",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [makeRouteCandidates()[2]],
		});
		assert.equal(turnC.route.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.ok(materializedToml.includes("[mcp_servers.codegraph]"));
		assert.ok(!materializedToml.includes("[mcp_servers.idu-pi]"));
		assert.ok(materializedAgents.includes("poda-backpack-item: instruction:codegraph-guidance"));
		assert.equal(turnC.deliveredBackpack?.deliveredMatchesPlan, true);
		assert.ok(turnC.verifiedBackpackUsage?.verifiedUsedIds.includes("mcp:codegraph"));

		// ------------------------------------------------------------------
		// CASE D: Security audit + independent verifier + frequency != dispensability
		// ------------------------------------------------------------------
		let skillFileMaterialized = false;
		const ctrlD = new PodaController({
			conversationId: "case-d",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: join(eco.rootDir, "state-d"),
			dryRun: true,
			authority: makeControlPlaneAuthority(),
			executors: {
				codex: createCompilingDryRunExecutor({
					harness: "codex",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
					usedCapabilityIds: ["skill:security-audit-practice"],
					onCompiled: (_plan, _delivered, capsuleDir) => {
						skillFileMaterialized = existsSync(
							join(capsuleDir!, "skills", "security-audit-practice", "SKILL.md"),
						);
					},
				}),
			},
			verifier: {
				verifierId: "independent:security-verifier",
				usesModelInference: false,
				async verify() {
					return {
						executed: true,
						verifierId: "independent:security-verifier",
						verifiedPass: true,
						defectsCount: 0,
						evidenceRefs: ["sec-audit-check-01"],
						notes: ["All security invariants verified independently."],
					};
				},
			},
			ecosystemCatalog: eco.catalog,
		});
		const turnD = await ctrlD.handleTurn({
			taskId: "case-d-security-audit",
			prompt: "Run a security vulnerability audit on auth boundary and injection checks",
			taskClass: "multi_module",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [makeRouteCandidates()[2]],
		});
		assert.equal(skillFileMaterialized, true);
		assert.ok(turnD.plannedBackpack?.selected.map((s) => s.id).includes("skill:security-audit-practice"));
		assert.equal(turnD.plannedBackpack?.proposals.auditLevel, "cross_harness_audit");
		assert.equal(turnD.verification.executed, true);
		assert.equal(turnD.verification.verifiedPass, true);
		const subtractive = ctrlD.proposeSubtractiveAblations();
		assert.equal(subtractive.autoEditForbidden, true);
		assert.equal(subtractive.frequencyNotProofOfDispensability, true);
		assert.ok(subtractive.epistemicNote.toLowerCase().includes("frequency"));

		// ------------------------------------------------------------------
		// CASE E: Complex architecture task justifying optional traditional IDU-PI orchestrator
		// ------------------------------------------------------------------
		const ctrlE = new PodaController({
			conversationId: "case-e",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: join(eco.rootDir, "state-e"),
			dryRun: true,
			authority: makeControlPlaneAuthority(),
			executors: {
				codex: createCompilingDryRunExecutor({
					harness: "codex",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
				}),
			},
			ecosystemCatalog: eco.catalog,
		});
		const turnE = await ctrlE.handleTurn({
			taskId: "case-e-complex-arch",
			prompt: "Orchestrate multi-worker subsystem architecture migration with SDD openspec",
			taskClass: "architecture",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
			candidates: [makeRouteCandidates()[3]],
		});
		assert.equal(turnE.route.recommendedRoute, "R2_COMPOSITE_DELEGATE");
		assert.equal(turnE.plannedBackpack?.proposals.methodologyId, "methodology:sdd");
		assert.ok(
			turnE.plannedBackpack?.selected
				.map((s) => s.id)
				.includes("strategy:traditional-idu-pi-orchestrator"),
		);
		assert.equal(turnE.plannedBackpack?.proposals.requiresParentOrchestrator, false);

		// ------------------------------------------------------------------
		// CASE F: Optional ControlledWorkerCapabilityBroker + broker-less operation
		// ------------------------------------------------------------------
		const readOnlyAuthority = makeControlPlaneAuthority({ maxAllowedIntent: "read" });
		const broker = new ControlledWorkerCapabilityBroker({
			catalog: eco.catalog,
			authority: readOnlyAuthority,
			maxGrantsPerRun: 2,
		});

		const okRes = await broker.requestCapability({
			workerRunId: "worker-run-1",
			taskId: "case-f-1",
			action: "retrieve",
			capabilityId: "skill:code-explore",
			requestedDataClass: "D0",
			requestedIntent: "read",
		});
		assert.equal(okRes.ok, true);
		assert.equal((okRes.payload as { capabilityId?: string }).capabilityId, "skill:code-explore");

		const recRes = await broker.requestCapability({
			workerRunId: "worker-run-1",
			taskId: "case-f-2",
			action: "prepare_specialist",
		});
		assert.equal(recRes.ok, false);
		assert.equal(recRes.status, "blocked_security");

		const dumpRes = await broker.requestCapability({
			workerRunId: "worker-run-1",
			taskId: "case-f-3",
			action: "discover",
			query: "*",
		});
		assert.equal(dumpRes.ok, false);
		assert.equal(dumpRes.status, "blocked_security");

		const escRes = await broker.requestCapability({
			workerRunId: "worker-run-1",
			taskId: "case-f-4",
			action: "invoke",
			capabilityId: "skill:code-explore",
			requestedIntent: "destructive",
		});
		assert.equal(escRes.ok, false);
		assert.equal(escRes.status, "blocked_authority");

		const quarRes = await broker.requestCapability({
			workerRunId: "worker-run-1",
			taskId: "case-f-5",
			action: "retrieve",
			capabilityId: "skill:quarantined-untrusted",
		});
		assert.equal(quarRes.ok, false);
		assert.equal(quarRes.status, "blocked_security");

		const deniedRes = await broker.requestCapability({
			workerRunId: "worker-run-1",
			taskId: "case-f-6",
			action: "retrieve",
			capabilityId: "mcp:idu-pi",
		});
		assert.equal(deniedRes.ok, false);
		assert.equal(deniedRes.status, "blocked_security");

		assert.equal(broker.auditLog.length, 6);
		assert.equal(broker.auditLog.filter((a) => a.granted).length, 1);

		const ctrlNoBroker = new PodaController({
			conversationId: "case-f-no-broker",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: join(eco.rootDir, "state-f-no-broker"),
			dryRun: true,
			authority: makeControlPlaneAuthority(),
			workerCapabilityBroker: null,
			executors: {
				opencode: createCompilingDryRunExecutor({
					harness: "opencode",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
				}),
			},
			ecosystemCatalog: eco.catalog,
		});
		assert.equal(ctrlNoBroker.getWorkerCapabilityBroker(), null);
		const turnNoBroker = await ctrlNoBroker.handleTurn({
			prompt: "Small edit without broker or idu_do",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [makeRouteCandidates()[1]],
			zeroOptionalComponents: true,
		});
		assert.equal(turnNoBroker.route.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.equal(turnNoBroker.mediation.mode, "none");

		// ------------------------------------------------------------------
		// CASE G: Compatible session reuse AND refusal of session with revoked capability / escalated intent
		// ------------------------------------------------------------------
		const stateG = join(eco.rootDir, "state-g");
		const codexCand = makeRouteCandidates()[2];
		const ctrlG1 = new PodaController({
			conversationId: "case-g",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: stateG,
			dryRun: true,
			authority: makeControlPlaneAuthority({ maxAllowedIntent: "write" }),
			executors: {
				codex: createCompilingDryRunExecutor({
					harness: "codex",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
				}),
			},
			ecosystemCatalog: eco.catalog,
		});

		const tG1 = await ctrlG1.handleTurn({
			taskId: "case-g-t1",
			prompt: "Explore callers using codegraph",
			taskClass: "lookup",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [codexCand],
		});
		const sess1Id = ctrlG1.getOperationalState().activeSessionId!;
		assert.equal(tG1.route.reusedSessionId, null);
		assert.ok(tG1.plannedBackpack?.selected.map((s) => s.id).includes("mcp:codegraph"));

		const tG2 = await ctrlG1.handleTurn({
			taskId: "case-g-t2",
			prompt: "Explore impact using codegraph again",
			taskClass: "lookup",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [codexCand],
		});
		assert.equal(tG2.plannedBackpack?.sessionContinuity.status, "reuse_compatible_session");
		assert.equal(tG2.route.reusedSessionId, sess1Id);

		// Policy tightens: `mcp:codegraph` revoked AND authority reduced to `read`
		const revokedCatalog: EcosystemCatalogSnapshot = {
			...eco.catalog,
			entries: eco.catalog.entries.map((e) =>
				e.id === "mcp:codegraph" ? { ...e, trustState: "revoked" as const } : e,
			),
		};
		const ctrlG2 = new PodaController({
			conversationId: "case-g",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: stateG,
			dryRun: true,
			authority: makeControlPlaneAuthority({ maxAllowedIntent: "read" }),
			executors: {
				codex: createCompilingDryRunExecutor({
					harness: "codex",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
				}),
			},
			ecosystemCatalog: revokedCatalog,
		});
		const tG3 = await ctrlG2.handleTurn({
			taskId: "case-g-t3",
			prompt: "Inspect code without revoked permissions",
			taskClass: "lookup",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [codexCand],
		});
		assert.equal(
			tG3.plannedBackpack?.sessionContinuity.status,
			"refused_forbidden_capability_or_permission",
		);
		assert.ok(tG3.plannedBackpack!.sessionContinuity.offendingCapabilityIds.length > 0);
		assert.equal(tG3.route.reusedSessionId, null);
		assert.notEqual(ctrlG2.getOperationalState().activeSessionId, sess1Id);

		// ------------------------------------------------------------------
		// CASE H: Abstention under D3 privacy & budget exhaustion + delayed defect
		// ------------------------------------------------------------------
		const remoteOpenCode = makeRouteCandidates()[1];
		const ctrlHPrivacy = new PodaController({
			conversationId: "case-h-privacy",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: join(eco.rootDir, "state-h-privacy"),
			dryRun: true,
			authority: makeControlPlaneAuthority({ floorDataClass: "D3" }),
			executors: {
				opencode: createCompilingDryRunExecutor({
					harness: "opencode",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
				}),
			},
			ecosystemCatalog: eco.catalog,
		});

		const turnD3 = await ctrlHPrivacy.handleTurn({
			taskId: "case-h-d3",
			prompt: "Analyze secret keys and private token",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			requestedDataClass: "D0",
			candidates: [remoteOpenCode],
		});
		assert.equal(turnD3.dataClass, "D3");
		assert.equal(turnD3.route.recommendedRoute, "R3_ABSTAIN");
		assert.equal(turnD3.inferenceTelemetry.agentProcessesStarted, 0);

		const turnD3Clean = await ctrlHPrivacy.handleTurn({
			taskId: "case-h-d3-route",
			prompt: "Analyze secret keys and private token",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			requestedDataClass: "D3",
			candidates: [remoteOpenCode],
		});
		assert.equal(turnD3Clean.dataClass, "D3");
		assert.equal(turnD3Clean.route.recommendedRoute, "R3_ABSTAIN");
		assert.ok(turnD3Clean.route.violations.some((v) => v.code === "PRIVACY_D3_FORBIDDEN"));
		assert.equal(turnD3Clean.inferenceTelemetry.agentProcessesStarted, 0);
		assert.ok(turnD3Clean.predictionId);

		const expensiveCandidate: RouteCandidate = {
			...remoteOpenCode,
			candidateId: "r1:expensive-metered",
			billingKind: "low_cost_api",
			economics: {
				meteredCostUsd: 0.95,
				apiEquivalentUsd: 0.95,
				quotaDeltaByAccount: {},
				latencyMs: 10_000,
				overhead: makeOverhead(),
			},
		};
		const ctrlHBudget = new PodaController({
			conversationId: "case-h-budget",
			projectId: "poda-test",
			workspacePath: eco.workspaceDir,
			stateRootDir: join(eco.rootDir, "state-h-budget"),
			dryRun: true,
			authority: makeControlPlaneAuthority(),
			executors: {
				opencode: createCompilingDryRunExecutor({
					harness: "opencode",
					homeDir: eco.homeDir,
					iduHome: eco.iduHome,
				}),
			},
			ecosystemCatalog: eco.catalog,
		});
		const turnBudget = await ctrlHBudget.handleTurn({
			taskId: "case-h-budget-exceeded",
			prompt: "Run paid edit over budget cap",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [expensiveCandidate],
		});
		assert.equal(turnBudget.route.recommendedRoute, "R3_ABSTAIN");
		assert.ok(turnBudget.route.violations.some((v) => v.code === "BUDGET_METERED_EXCEEDED"));
		assert.equal(turnBudget.inferenceTelemetry.agentProcessesStarted, 0);

		// Delayed post-completion defect linked back to PredictionRecord & ExperienceRecord
		const delayed = ctrlHPrivacy.recordDelayedDefect({
			predictionId: turnD3Clean.predictionId!,
			experienceId: turnD3Clean.experienceId!,
			taskId: "case-h-d3-route",
			defectsDiscovered: 1,
			defectSummary: "Delayed audit finding logged post-completion",
		});
		assert.equal(delayed.discoveryTiming, "post_completion_delayed");
		assert.equal(delayed.autonomousLearningApplied, false);
		assert.equal(delayed.autoEditForbidden, true);
		assert.equal(ctrlHPrivacy.readPredictionDeviations().records.length, 2);
	} finally {
		safeRm(eco.rootDir);
	}
});

test("P03.1-Live OpenCodeRealStockExecutorAdapter captures non-secret observedToolNames and maps matching MCPs into verifiedUsedCapabilityIds honestly", async () => {
	const eco = buildSyntheticEcosystemFixture();
	try {
		const plan = await planTaskBackpack({
			taskId: "oc-tool-capture",
			projectId: "poda-test",
			prompt: "Explore callers and dependencies with impact analysis",
			taskClass: "lookup",
			effectiveDataClass: "D0",
			effectiveIntent: "read",
			targetHarness: "opencode",
			isWorkerExecution: true,
			catalog: eco.catalog,
		});
		assert.ok(plan.selected.some((s) => s.id === "mcp:codegraph"));

		const mockScript = join(eco.rootDir, "mock-oc-tool.mjs");
		writeFileSync(
			mockScript,
			[
				'console.log(JSON.stringify({ type: "tool_use", sessionID: "ses_tool_test_1", part: { type: "tool", tool: "codegraph_codegraph_explore", state: { status: "completed" } } }));',
				'console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_tool_test_1", part: { tokens: { input: 1000, output: 120, cache: { read: 200, write: 0 } } } }));',
			].join("\n"),
			"utf8",
		);

		const adapter = new OpenCodeRealStockExecutorAdapter({
			cliVersion: "2.5.1",
			workspacePath: eco.workspaceDir,
			homeDir: eco.homeDir,
			iduHome: eco.iduHome,
			dataClass: "D0",
			quotaKnown: false,
			modelAttestation: {
				harness: "opencode",
				model: "opencode/deepseek-v4.1-flash-free",
				provider: "opencode",
				account: "opencode-zen-free",
				endpoint: "https://opencode.ai/inference/openai/v1/chat/completions",
				billingKind: "free",
				tariffVerifiedAt: "2026-12-13T18:00:00Z",
				attestationSource: "operator_verified_preflight",
				preflightEvidenceRef: "offline-test",
				noFallbackToUnapproved: true,
				disallowPaidFallback: true,
				internalDataTiersNotContractualProof: true,
			},
			preventiveLimits: {
				allowLiveExecution: true,
				liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
				allowedDataClasses: ["D0"],
				maxProcessesTotal: 2,
				maxCumulativeTokensTotal: 80_000,
				maxCumulativeStreamStepEvents: 12,
				maxCumulativeWallClockMs: 60_000,
				reactiveMaxMeteredUsd: 0.05,
				providerBillingCapGuaranteed: false,
				requirePureStockS0: false,
				unknownQuotaException: {
					enabled: true,
					scope: "canary_d0_only",
					maxProcesses: 2,
					rationale: "offline unit test",
				},
			},
			reactiveLimits: {
				maxStreamStepEventsPerTurn: 6,
				maxTotalTokensPerTurn: 40_000,
				maxWallClockMs: 20_000,
				maxObservedMeteredUsd: 0.05,
			},
			testCommandOverride: { command: process.execPath, args: [mockScript] },
		});

		const res = await adapter.execute({
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			mediation: "none",
			sessionId: "poda-oc-tool-sess",
			nativeSessionId: null,
			resumed: false,
			parentSessionId: null,
			identity: {
				projectId: "poda-test",
				workspacePath: eco.workspaceDir,
				accountKey: "opencode-zen-free",
				model: "opencode/deepseek-v4.1-flash-free",
				harness: "opencode",
				cliVersion: "2.5.1",
				toolConfigHash: "t0",
				effectivePolicyHash: "p0",
				capsuleIsolation: "certified",
				fingerprintSha256: "fp-oc-tool",
			},
			prompt: "Explore callers and dependencies",
			absenceCatchup: null,
			allowedMcps: ["codegraph"],
			plannedBackpack: plan,
			ecosystemCatalog: eco.catalog,
			dryRun: false,
		});

		assert.equal(res.ok, true);
		assert.equal(res.deliveredBackpack?.deliveredMatchesPlan, true);
		assert.deepEqual(adapter.auditLog[0]?.observedToolNames, ["codegraph_codegraph_explore"]);
		assert.deepEqual(res.verifiedUsedCapabilityIds, ["mcp:codegraph"]);
	} finally {
		safeRm(eco.rootDir);
	}
});
