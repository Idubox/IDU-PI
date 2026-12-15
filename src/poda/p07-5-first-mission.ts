/**
 * PODA v0.1 — executable (but inactive) first self-development mission and
 * minimal LIVE test contracts.
 *
 * The first mission's deliverables are verified by protected build/tests and a
 * randomized protected acceptance script; an empty, incomplete or hardcoded UI
 * cannot pass. The minimal LIVE contract is synthetic D0, one turn, and stays
 * inactive until an approved activation artifact exists.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PodaV01MissionSpec } from "./p07-5-mission-runtime.js";
import type { PodaVerifierArtifactSource, PodaVerifierCriteria } from "./p07-5-two-phase-verifier.js";
import type { PodaSanitizedSelfDevWorkspacePlan } from "./poda-mission-contract.js";
import { PODA_OBSERVER_SIDE_CARD_IDS } from "./poda-observer-contract.js";
import { buildPodaCommandCodeReasoningProfile } from "./p07-5-reasoning-profile.js";
import type {
	PodaLiveActivationEnvelope,
} from "./p07-5-live-readiness.js";
import {
	PODA_LIVE_MINIMAL_BUDGET,
	PODA_LIVE_MINIMAL_POLICY,
	PODA_LIVE_PROVIDER_IDENTITY,
	PODA_LIVE_SERVICE_WINDOW_PROVENANCE,
} from "./p07-5-live-readiness.js";

export const PODA_OBSERVER_MISSION_ID = "poda-first-selfdev-readonly-observer";
export const PODA_LIVE_MINIMAL_MISSION_ID = "poda-live-minimal-d0";

/**
 * Observer development mission per-request output ceiling. This is a mission
 * policy value, not a verified provider/model capability claim: the model can
 * still terminate earlier with length. 512 (legacy minimal) was exhausted
 * entirely by reasoning in R3; 8192 leaves room for reasoning + visible text +
 * tool-call arguments while broker admission still clamps against remaining
 * mission gross/new budgets and reserves. It is intentionally mission-specific.
 */
export const PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST = 8192;
/** Legacy minimal one-turn mission retains its explicit small output ceiling. */
export const PODA_MINIMAL_MAX_OUTPUT_TOKENS_PER_REQUEST = 512;

export const PODA_REASONING_PROBE_MISSION_ID = "poda-reasoning-write-probe-d0";

/**
 * Independent, reduced and explicit D0 probe budget. One request/turn/process
 * is enough for a small programming write; 20k gross / 12k new leaves room for
 * the 8192 output ceiling under the precautionary byte admission ceiling while
 * staying far below the observer mission budget. Quota caps and reserves stay
 * conservative; no additional USD spend and no fallback are permitted.
 */
export const PODA_REASONING_PROBE_BUDGET = Object.freeze({
	maxTurns: 1,
	maxGenerativeProcesses: 1,
	maxGrossTokens: 20_000,
	maxNewTokens: 12_000,
	maxWallClockMs: 120_000,
	maxNativeActivityEvents: 20,
	maxAdditionalUsd: 0,
	providerCaps: Object.freeze({ commandcode: Object.freeze({ max5hPp: 1, maxWeeklyPp: 0.5 }) }),
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
});

export const PODA_REASONING_PROBE_POLICY = Object.freeze({
	...PODA_LIVE_MINIMAL_POLICY,
	policyVersion: "poda-reasoning-write-probe/v1",
	reasoningEffortControlRequired: true,
	effectiveEffortObservability: "unknown_until_provider_evidence",
	noModelOrProviderFallback: true,
	independentBehavioralAcceptance: true,
});

export const PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT = [
	"const fs=require('fs');",
	"const src=fs.readFileSync('temperature.mjs','utf8');",
	"const bytes=Buffer.byteLength(src,'utf8');",
	"if(bytes<80||bytes>8000) throw new Error('temperature.mjs size out of bounds: '+bytes);",
	"import('./temperature.mjs').then((m)=>{",
	"const near=(a,b)=>typeof a==='number'&&Number.isFinite(a)&&Math.abs(a-b)<1e-9;",
	"for(const [c,f] of [[0,32],[100,212],[-40,-40],[37,98.6]]){ if(!near(m.celsiusToFahrenheit(c),f)) throw new Error('celsiusToFahrenheit failed for '+c); }",
	"for(const [f,c] of [[32,0],[212,100],[-40,-40],[100,37.8]]){ if(!near(m.fahrenheitToCelsius(f),c)) throw new Error('fahrenheitToCelsius failed for '+f); }",
	"console.log('PODA_REASONING_WRITE_PROBE_OK');",
	"}).catch((err)=>{console.error(err&&err.stack||String(err));process.exit(1);});",
].join("");

/**
 * Observer mission policy. It preserves the minimal LIVE safety invariants but
 * is a distinct policy identity: the observer mission is multi-turn, read-only
 * in its product behavior, has controller-owned protected command execution and
 * permits corrective turns only from sanitized verified defects.
 */
export const PODA_OBSERVER_POLICY = Object.freeze({
	...PODA_LIVE_MINIMAL_POLICY,
	policyVersion: "poda-observer-readonly/v1",
	observerIsReadOnly: true,
	observerConsumesInference: false,
	controllerRunsProtectedCommands: true,
	correctiveTurnsFromSanitizedDefectsOnly: true,
	agentTools: Object.freeze(["read", "write", "edit"]),
});

export const PODA_OBSERVER_REQUIRED_FILES = Object.freeze([
	{ path: "src/poda/observer/index.ts", minBytes: 120 },
	{ path: "src/poda/observer/observer-model.ts", minBytes: 600 },
	{ path: "src/poda/observer/observer-render.ts", minBytes: 600 },
	{ path: "src/poda/observer/observer-html.ts", minBytes: 300 },
	{ path: "test/poda-observer.test.ts", minBytes: 300 },
]);

export const PODA_OBSERVER_AUTHORIZED_PATHS = Object.freeze([
	"src/poda/observer/**",
	"test/poda-observer.test.ts",
]);

export const PODA_OBSERVER_WORKSPACE_PLAN: PodaSanitizedSelfDevWorkspacePlan = Object.freeze({
	schemaVersion: 1,
	missionId: PODA_OBSERVER_MISSION_ID,
	sourceRepoRole: "approved_snapshot_source_only",
	sourceRepoClassifiedAsD0: false,
	derivedWorkspaceKind: "isolated_copy_without_git_history_secrets_or_global_config",
	sourceAllowlist: Object.freeze([
		"package.json",
		"tsconfig.json",
		"src/poda/poda-observer-contract.ts",
		"src/poda/poda-event-journal.ts",
		"docs/poda/poda-mission-contract.md",
	]),
	authorizedNewDirectories: Object.freeze(["src/poda/observer", "test"]),
	excludedPatterns: Object.freeze([
		".git/**",
		".env",
		".env.*",
		"**/*secret*",
		"**/*.key",
		"**/*.pem",
		"**/auth.json",
		"**/credentials*",
		"**/node_modules/**",
		"dist/**",
		"openspec/**",
		"odd/**",
		"C:/Users/**",
		"/home/**",
		"src/poda/verifier/**",
		"src/poda/pellizco.ts",
		"src/poda/poda-budget-ledger.ts",
	]),
	requiresSecretAndPiiScan: true,
	requiresExplicitDataClassAssignmentAfterSanitization: true,
	proposedDerivedWorkspaceDataClass: "D0",
	notes: Object.freeze([
		"Only the explicit observer dependency closure is copied; node_modules is mounted read-only from the approved dependency store.",
		"Protected verifier artifacts, secrets, private memories and the rest of the repository are never copied.",
		"The derived copy receives D0 only after a clean secret/PII scan; the source repository remains outside mission authorization.",
		"Build and tests must run in the derived workspace before the mission is authorized.",
	]),
});

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function artifactSource(params: {
	repoRoot: string;
	revisionSha: string;
	artifactPath: string;
}): PodaVerifierArtifactSource {
	return {
		kind: "approved_revision",
		repoRoot: params.repoRoot,
		approvedRevisionSha: params.revisionSha,
		artifactPath: params.artifactPath,
		artifactSha256: sha256File(join(params.repoRoot, params.artifactPath)),
	};
}

export interface PodaObserverMissionBuildOptions {
	readonly verifierRepoRoot: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly candidateExecutorArtifactPath: string;
	readonly evaluatorArtifactPath: string;
	readonly observerAcceptanceArtifactPath: string;
	readonly observerWorkerArtifactPath: string;
	readonly observerObservationArtifactPath: string;
	readonly piPackageDir: string;
	readonly dependencySourceDir: string;
	readonly workspaceSourceDir: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly activation: PodaLiveActivationEnvelope | null;
}

function observerCriteria(missionId: string): PodaVerifierCriteria {
	return {
		schemaVersion: 1,
		missionId,
		authorizedPaths: [...PODA_OBSERVER_AUTHORIZED_PATHS],
		forbiddenPaths: [
			"package.json",
			"tsconfig.json",
			"src/poda/poda-observer-contract.ts",
			"src/poda/poda-event-journal.ts",
			"src/poda/verifier/observer-acceptance.cjs",
			"src/poda/verifier/p07-5-observer-candidate-worker.cjs",
			"src/poda/verifier/p07-5-observer-observation.cjs",
		],
		generatedPaths: ["dist/**"],
		requiredFiles: PODA_OBSERVER_REQUIRED_FILES.map((file) => ({
			path: file.path,
			minBytes: file.minBytes,
		})),
		commands: [
			{ id: "typescript-build", command: "node", args: ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], timeoutMs: 120_000, stage: "build" },
			{ id: "observer-unit-tests", command: "node", args: ["--test", "dist/test/poda-observer.test.js"], timeoutMs: 120_000, stage: "test" },
			{
				id: "observer-protected-acceptance",
				command: "node",
				args: ["/verifier/observer-acceptance.cjs", "--tag", "{{RANDOM_TAG}}"],
				timeoutMs: 120_000,
				captureStdout: true,
				stage: "acceptance",
			},
		],
		observerAcceptance: {
			requiredSections: [...PODA_OBSERVER_SIDE_CARD_IDS],
		},
	};
}

export function buildPodaObserverFirstMissionSpec(options: PodaObserverMissionBuildOptions): PodaV01MissionSpec {
	const evaluator = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.evaluatorArtifactPath,
	});
	const acceptance = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.observerAcceptanceArtifactPath,
	});
	const worker = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.observerWorkerArtifactPath,
	});
	const observation = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.observerObservationArtifactPath,
	});
	const budget = {
		maxTurns: 8,
		maxGenerativeProcesses: 8,
		maxGrossTokens: 400_000,
		maxNewTokens: 80_000,
		maxWallClockMs: 900_000,
		maxNativeActivityEvents: 120,
		maxAdditionalUsd: 0,
		providerCaps: { commandcode: { max5hPp: 5, maxWeeklyPp: 2 } },
		reserve5hPct: 20,
		reserveWeeklyPct: 25,
	};
	return {
		schemaVersion: 1,
		missionContract: {
			schemaVersion: 1,
			missionId: PODA_OBSERVER_MISSION_ID,
			objective:
				"Develop PODA's first read-only observability interface from the sanitized dependency-closed workspace as the approved PODA Cockpit operational panel in neon, inspired by Gentle Shell, separating equivalent cost, real spend and quotas.",
			acceptanceCriteria: [
				"The sanitized workspace builds and the observer unit tests pass.",
				"The protected randomized acceptance script passes all required surfaces with content and behavior checks: top bar, collapsible side cards, conversation, per-agent streams, tools/events, sessions, backpacks, changes, evidence, Engram, quotas, tokens, cache, economy, memory, Cerebelo and El Pellizco.",
				"The interface follows the approved PODA Cockpit operational-panel visual specification: thin top bar, approximately 70/30 main/side-panel split, compact general/per-agent tabs, very dark navy background, thin violet borders, legible monospace typography, discreet state colors, groupable/collapsible tools, understandable limit/interruption/stagnation warnings, collapsed technical events by default, no private reasoning, no giant metric cards or enterprise dashboard appearance, and no new cockpit or duplicated input surface; deterministic renders are prepared for later separate operator usability review.",
				"Backpacks expose tools, skills, MCP and exposed/omitted/unknown capabilities with evidence; changes show paths, status and authorized diff state; evidence references journal/ledger/verifications/artifacts; sessions show identifiers, executors, continuity and reuse.",
				"Engram renders available, unavailable, not_mounted and unknown states plus effective read/write permissions without fabricating data.",
				"Tokens/cache differentiate gross, new, input, output, cacheRead, cacheWrite and conservative reservations; economy keeps additional spend, API-equivalent cost, included credits and quotas separate.",
				"Missing data renders as unknown or explicit states; legitimate zero values render as 0. Public responses per agent, incremental journal updates and duplicate-event idempotence are preserved.",
				"Observing consumes no inference, alters no agent context/cache/sessions/controller state, writes no files and interrupts no session.",
				"Empty files, missing exports, incomplete surfaces, forged output and hardcoded/fictitious output are rejected by El Pellizco.",
			],
			authorizedPaths: [...PODA_OBSERVER_AUTHORIZED_PATHS],
			dataClass: "D0",
			budget,
			deadline: { maxWallClockMs: budget.maxWallClockMs, deadlineAt: null },
			eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: options.approvedRevisionRef,
				approvedRevisionSha: options.approvedRevisionSha,
				verifierArtifactPath: options.evaluatorArtifactPath,
				verifierArtifactSha256: evaluator.artifactSha256,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: [...PODA_OBSERVER_AUTHORIZED_PATHS],
			},
		},
		authorization: {
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "pi-commandcode-deepseek-v4.1-flash",
			harness: "pi",
			provider: "commandcode",
			model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			piPackageDir: options.piPackageDir,
			piVersion: "1.10.0",
			tools: ["read", "write", "edit"],
			maxOutputTokensPerRequest: PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST,
			reasoning: buildPodaCommandCodeReasoningProfile({
				effort: "off",
				model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
				harnessVersion: "1.10.0",
			}),
			imageTag: "node:24",
			maxWallClockMs: 240_000,
			memoryArmId: "main",
			dependencySourceDir: options.dependencySourceDir,
		},
		turns: [
			{
				prompt:
					"Work unit 1 of 5. Read src/poda/poda-observer-contract.ts, src/poda/poda-event-journal.ts and docs/poda/poda-mission-contract.md in the sanitized workspace; package.json and tsconfig.json define the build. This turn's single file deliverable is src/poda/observer/observer-model.ts: implement the pure observer view model, deterministic fixture rendering helpers, unknown-vs-zero handling, duplicate-event idempotence, escaped/safe view data and required contract surfaces. Use only the provided read/write/edit file tools and write only observer-model.ts in this turn; later turns cover the other files. The controller, not the agent, runs build, unit tests and protected acceptance. You are authorized to write this candidate file inside the authorized paths during development; the finished observer product must remain passive and read-only (no execution authority, no inference consumption, no state writes, no context changes and no session interruption).",
			},
			{
				prompt:
					"Work unit 2 of 5. This turn's single file deliverable is src/poda/observer/observer-render.ts: implement the terminal renderer for the approved PODA Cockpit operational panel in neon, inspired by Gentle Shell: a human work tool, not an audit or enterprise dashboard. Use a thin top bar with PODA Cockpit, active/configured sessions and executors, accumulated API-equivalent cost, context utilization when available and operational status; approximately 70% conversation/work area and 30% collapsible side panel; compact general and per-agent tabs; very dark navy background, thin violet borders, legible monospace typography and discreet status/error/warning colors; no giant metric cards, oversized numbers, excessive decoration or enterprise dashboard look. Show chronological conversation, public agent responses, groupable/collapsible tool activity, relevant Cerebelo decisions, relevant El Pellizco results, understandable limit/interruption/stagnation warnings and per-agent activity selection; keep technical events collapsed by default and never expose private reasoning. In the side panel group sessions/executors, changes/evidence, integrations/backpacks, quotas/tokens/cache/economy, Cerebelo, El Pellizco and Engram/memory compactly without unnecessarily displacing conversation. Preserve unknown as unknown, legitimate zero as 0, keep API-equivalent cost, additional spend, included credits and quotas separate, and preserve all required contract surfaces and field-value associations. Use write for this file; small incremental edit calls to an already-created file are allowed only when needed for compatibility, never generate several large files in one turn. The controller runs protected verification.",
			},
			{
				prompt:
					"Work unit 3 of 5. This turn's single file deliverable is src/poda/observer/observer-html.ts: implement the HTML renderer for the same approved PODA Cockpit operational panel in neon inspired by Gentle Shell: very dark navy background, thin violet borders, legible monospace typography, discreet state colors, thin top bar with PODA Cockpit and operational indicators, approximately 70% main conversation/work area with 30% collapsible side panel, compact tabs, groupable/collapsible tool activity, understandable warnings and no giant metric cards/oversized numbers/excessive decoration/enterprise dashboard look. Use the dark theme marker data-theme=\"gentle-shell-dark\", details/summary collapsible panels, the same required data-card sections, escaped dynamic text and active-content-safe structural markup with safe CSS only. Keep technical events collapsed by default and never expose private reasoning. The existing cockpit owns the bottom input area; do not build a new cockpit or duplicate interaction mechanisms, and keep the observer passive/read-only. Keep renders deterministic from fixtures so later human visual review can capture them; functional El Pellizco approval is separate from operator usability approval. Use write for this file; small incremental edit calls to earlier files are allowed only when needed for compatibility, never generate several large files in one turn. The controller runs build, unit tests and protected acceptance.",
			},
			{
				prompt:
					"Work unit 4 of 5. This turn's single file deliverable is src/poda/observer/index.ts: implement the small entrypoint that re-exports the observer view model, terminal renderer and HTML renderer with a stable public API matching the contract. Do not rewrite the large renderer/model files; use small edit calls only if an export compatibility fix is required. Use only the provided file tools; the controller runs protected verification.",
			},
			{
				prompt:
					"Work unit 5 of 5. This turn's single file deliverable is test/poda-observer.test.ts: add focused deterministic unit tests for the observer view model, public responses, per-agent selection, collapsible tools, warnings for limits/interruptions/stagnation, unknown vs zero, duplicate-event idempotence, safe HTML/CSS structure and field-value associations. Use small edit calls on implementation files only if a failing test reveals a concrete defect; do not rewrite multiple large files. Review the approved PODA Cockpit operational panel in neon visual specification (thin top bar, 70/30 main/side-panel split, compact tabs, very dark navy, thin violet borders, monospace, no private reasoning, no new cockpit/input duplication, passive read-only observer) and ensure the tests pin the required behaviors. Do not modify protected dependencies, package.json, tsconfig or verifier artifacts. The controller runs final protected verification and ends the mission early when criteria pass; prepare deterministic renders for later operator visual usability review, which remains separate from the functional verdict.",
			},
		],
		supervisedCycle: {
			enabled: true,
			maxAttempts: 8,
			maxFeedbackChars: 4000,
		},
		upstream: {
			mode: "real_provider",
			activation: options.activation,
			policy: PODA_OBSERVER_POLICY,
			quotaSnapshot: null,
			cacheSimulated: false,
		},
		verification: {
			criteria: observerCriteria(PODA_OBSERVER_MISSION_ID),
			candidateExecutor: artifactSource({
				repoRoot: options.verifierRepoRoot,
				revisionSha: options.approvedRevisionSha,
				artifactPath: options.candidateExecutorArtifactPath,
			}),
			evaluator,
			protectedArtifacts: [
				{ source: acceptance, targetName: "observer-acceptance.cjs" },
				{ source: worker, targetName: "p07-5-observer-candidate-worker.cjs" },
				{ source: observation, targetName: "p07-5-observer-observation.cjs" },
			],
			dependencySourceDir: options.dependencySourceDir,
		},
		workspace: { kind: "existing", sourceDir: options.workspaceSourceDir },
		memory: {
			armId: "main",
			files: {
				"mission-note.txt": "PODA first self-development mission. The observer must remain read-only and consume no inference.\n",
			},
		},
		cancelAfterMs: null,
	};
}

function liveCriteria(missionId: string, nonce: string): PodaVerifierCriteria {
	return {
		schemaVersion: 1,
		missionId,
		authorizedPaths: ["live-minimal-output.txt"],
		forbiddenPaths: ["input.txt"],
		requiredFiles: [
			{
				path: "live-minimal-output.txt",
				// The contract asks for a file containing the nonce; a nonce-only
				// file is valid and must not fail an arbitrary extra-byte floor.
				minBytes: Math.max(1, nonce.length),
				containsText: nonce,
			},
		],
		commands: [
			{
				id: "minimal-output-nonempty",
				command: "node",
				args: [
					"-e",
					"const fs=require('fs');const t=fs.readFileSync('live-minimal-output.txt','utf8').trim();if(!t)process.exit(1);",
				],
				timeoutMs: 10_000,
			},
		],
	};
}

export interface PodaMinimalLiveBuildOptions {
	readonly verifierRepoRoot: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly candidateExecutorArtifactPath: string;
	readonly evaluatorArtifactPath: string;
	readonly piPackageDir: string;
	readonly workspaceSourceDir: string;
	readonly nonce: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly activation: PodaLiveActivationEnvelope | null;
}

export function buildPodaMinimalLiveMissionSpec(options: PodaMinimalLiveBuildOptions): PodaV01MissionSpec {
	const evaluator = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.evaluatorArtifactPath,
	});
	return {
		schemaVersion: 1,
		missionContract: {
			schemaVersion: 1,
			missionId: PODA_LIVE_MINIMAL_MISSION_ID,
			objective:
				"Minimal synthetic D0 LIVE test: one real CommandCode response through real Pi in Docker, one native tool, streaming, observed usage/identity, fresh quota and independent verification.",
			acceptanceCriteria: [
				"One real generative response is received through the broker.",
				"Pi executes at least one native tool and creates the authorized output file.",
				"Streaming is observed end to end.",
				"Input, cached and output tokens are observed from the provider.",
				"Provider response identity matches the approved account/provider/model alias.",
				"Fresh quotas are read before the turn and observed after it.",
				"El Pellizco independently verifies the synthetic output.",
				"Mission containers are removed and the broker token is revoked at close.",
			],
			authorizedPaths: ["live-minimal-output.txt"],
			dataClass: "D0",
			budget: { ...PODA_LIVE_MINIMAL_BUDGET },
			deadline: { maxWallClockMs: PODA_LIVE_MINIMAL_BUDGET.maxWallClockMs, deadlineAt: null },
			eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: options.approvedRevisionRef,
				approvedRevisionSha: options.approvedRevisionSha,
				verifierArtifactPath: options.evaluatorArtifactPath,
				verifierArtifactSha256: evaluator.artifactSha256,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: ["live-minimal-output.txt"],
			},
		},
		authorization: {
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "pi-commandcode-deepseek-v4.1-flash",
			harness: "pi",
			provider: "commandcode",
			model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			piPackageDir: options.piPackageDir,
			piVersion: "1.10.0",
			tools: ["read", "write", "edit"],
			maxOutputTokensPerRequest: PODA_MINIMAL_MAX_OUTPUT_TOKENS_PER_REQUEST,
			reasoning: buildPodaCommandCodeReasoningProfile({
				effort: "off",
				model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
				harnessVersion: "1.10.0",
			}),
			imageTag: "node:24",
			maxWallClockMs: 180_000,
			memoryArmId: "main",
		},
		turns: [
			{
				prompt:
					"Synthetic D0 LIVE test. Read input.txt with a native tool, use a native tool to create live-minimal-output.txt containing the nonce value found in input.txt, then give a brief final response. Do not access any other resource.",
			},
		],
		upstream: {
			mode: "real_provider",
			activation: options.activation,
			policy: PODA_LIVE_MINIMAL_POLICY,
			quotaSnapshot: null,
			cacheSimulated: false,
		},
		verification: {
			criteria: liveCriteria(PODA_LIVE_MINIMAL_MISSION_ID, options.nonce),
			candidateExecutor: artifactSource({
				repoRoot: options.verifierRepoRoot,
				revisionSha: options.approvedRevisionSha,
				artifactPath: options.candidateExecutorArtifactPath,
			}),
			evaluator,
		},
		workspace: {
			kind: "existing",
			sourceDir: options.workspaceSourceDir,
		},
		memory: {
			armId: "main",
			files: { "mission-note.txt": "PODA minimal LIVE D0 test. Synthetic data only.\n" },
		},
		cancelAfterMs: null,
	};
}

function reasoningWriteProbeCriteria(missionId: string): PodaVerifierCriteria {
	return {
		schemaVersion: 1,
		missionId,
		authorizedPaths: ["temperature.mjs"],
		forbiddenPaths: ["README.md"],
		requiredFiles: [
			{
				path: "temperature.mjs",
				minBytes: 80,
				containsText: "export function celsiusToFahrenheit",
			},
		],
		commands: [
			{
				id: "reasoning-write-probe-behavior",
				command: "node",
				args: ["-e", PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT],
				timeoutMs: 15_000,
			},
		],
	};
}

export interface PodaReasoningWriteProbeBuildOptions {
	readonly verifierRepoRoot: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly candidateExecutorArtifactPath: string;
	readonly evaluatorArtifactPath: string;
	readonly piPackageDir: string;
	readonly workspaceSourceDir: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly activation: PodaLiveActivationEnvelope | null;
	readonly reasoningEffort?: "off" | "low";
}

export function buildPodaReasoningWriteProbeMissionSpec(
	options: PodaReasoningWriteProbeBuildOptions,
): PodaV01MissionSpec {
	const evaluator = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.evaluatorArtifactPath,
	});
	const effort = options.reasoningEffort ?? "off";
	return {
		schemaVersion: 1,
		missionContract: {
			schemaVersion: 1,
			missionId: PODA_REASONING_PROBE_MISSION_ID,
			objective:
				"Independent minimal D0 probe: verify modular reasoning-effort control and a small independent programming write through real Pi + CommandCode experimental, Docker, broker and independent El Pellizco verification.",
			acceptanceCriteria: [
				"Exactly one real generative turn and process run through Pi + CommandCode experimental via the broker and Docker; no automatic model or provider fallback is permitted.",
				"temperature.mjs is a small dependency-free programming file exporting celsiusToFahrenheit and fahrenheitToCelsius; protected behavioral acceptance validates several independent numeric cases, not a nonce echo.",
				"Per-request telemetry records requested effort, the actual wire parameter sent, requested/effective output limit, input/cache/output/reasoning usage, termination reason, public text presence and tool-call counts; effective provider effort is reported unknown unless observable.",
				"El Pellizco independently verifies the candidate output; mission containers are removed and the broker token is revoked at close.",
			],
			authorizedPaths: ["temperature.mjs"],
			dataClass: "D0",
			budget: { ...PODA_REASONING_PROBE_BUDGET },
			deadline: {
				maxWallClockMs: PODA_REASONING_PROBE_BUDGET.maxWallClockMs,
				deadlineAt: null,
			},
			eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash-reasoning-probe"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: options.approvedRevisionRef,
				approvedRevisionSha: options.approvedRevisionSha,
				verifierArtifactPath: options.evaluatorArtifactPath,
				verifierArtifactSha256: evaluator.artifactSha256,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: ["temperature.mjs"],
			},
		},
		authorization: {
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "pi-commandcode-deepseek-v4.1-flash-reasoning-probe",
			harness: "pi",
			provider: "commandcode",
			model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			piPackageDir: options.piPackageDir,
			piVersion: "1.10.0",
			tools: ["read", "write", "edit"],
			maxOutputTokensPerRequest: PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST,
			reasoning: buildPodaCommandCodeReasoningProfile({
				effort,
				model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
				harnessVersion: "1.10.0",
			}),
			imageTag: "node:24",
			maxWallClockMs: PODA_REASONING_PROBE_BUDGET.maxWallClockMs,
			memoryArmId: "main",
		},
		turns: [
			{
				prompt:
					"Small D0 programming write probe. Create temperature.mjs with two pure JavaScript exports: celsiusToFahrenheit(c) returning (c * 9 / 5 + 32) rounded to one decimal, and fahrenheitToCelsius(f) returning ((f - 32) * 5 / 9) rounded to one decimal. Keep the file small and dependency-free, write only temperature.mjs, and give a brief final response. The controller runs independent behavioral acceptance after your write.",
			},
		],
		supervisedCycle: {
			enabled: true,
			maxAttempts: 1,
			maxFeedbackChars: 800,
		},
		upstream: {
			mode: "real_provider",
			activation: options.activation,
			policy: PODA_REASONING_PROBE_POLICY,
			quotaSnapshot: null,
			cacheSimulated: false,
		},
		verification: {
			criteria: reasoningWriteProbeCriteria(PODA_REASONING_PROBE_MISSION_ID),
			candidateExecutor: artifactSource({
				repoRoot: options.verifierRepoRoot,
				revisionSha: options.approvedRevisionSha,
				artifactPath: options.candidateExecutorArtifactPath,
			}),
			evaluator,
		},
		workspace: {
			kind: "existing",
			sourceDir: options.workspaceSourceDir,
		},
		memory: {
			armId: "main",
			files: {
				"mission-note.txt":
					"PODA independent reasoning/write probe D0. Only temperature.mjs is authorized. Synthetic data only.\n",
			},
		},
		cancelAfterMs: null,
	};
}

export const PODA_FIRST_MISSION_POLICY = Object.freeze({
	serviceWindowProvenance: PODA_LIVE_SERVICE_WINDOW_PROVENANCE,
	unknownModelRevisionAttribution: "none",
	policyPromotionAllowed: false,
	observerIsReadOnly: true,
	observerConsumesInference: false,
});
