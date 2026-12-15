import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	PODA_LIVE_MINIMAL_BUDGET,
	PODA_LIVE_MINIMAL_POLICY,
	buildPodaLiveActivationTemplate,
	evaluatePodaLiveReadiness,
	isAllowedPodaEgressHost,
	parsePodaProviderUsage,
	validatePodaProviderIdentityEcho,
	type PodaLiveActivationEnvelope,
} from "../src/poda/p07-5-live-readiness.js";
import {
	buildIdentityAsExpected,
	type PodaBuildIdentity,
} from "../src/poda/p07-5-build-identity.js";
import {
	buildPodaMinimalLiveMissionSpec,
	buildPodaObserverFirstMissionSpec,
	PODA_OBSERVER_REQUIRED_FILES,
	PODA_OBSERVER_WORKSPACE_PLAN,
} from "../src/poda/p07-5-first-mission.js";
import { buildPodaSanitizedWorkspace } from "../src/poda/p07-5-sanitized-workspace.js";
import { runPodaObserverWorkspacePreflight } from "../src/poda/p07-5-workspace-preflight.js";
import { runPodaV01Mission } from "../src/poda/p07-5-mission-runtime.js";
import { validatePodaMissionContract } from "../src/poda/poda-mission-contract.js";
import { runDocker } from "../src/lab.js";
import type { QuotaSnapshot } from "../src/types.js";

const require = createRequire(import.meta.url);

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function tempVerifierRepo(): { root: string; sha: string; ref: string } {
	const root = mkdtempSync(join(tmpdir(), "poda-live-readiness-"));
	mkdirSync(join(root, "src", "poda", "verifier"), { recursive: true });
	for (const file of [
		"p07-5-candidate-executor.cjs",
		"p07-5-protected-evaluator.cjs",
		"p07-5-observer-acceptance.cjs",
		"p07-5-observer-candidate-harness.cjs",
		"p07-5-observer-observation.cjs",
	]) {
		cpSync(join(process.cwd(), "src", "poda", "verifier", file), join(root, "src", "poda", "verifier", file));
	}
	const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync(
		"git",
		["-c", "user.name=readiness", "-c", "user.email=readiness@example.invalid", "commit", "-qm", "artifacts"],
		{ cwd: root },
	);
	const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
	return { root, sha, ref: "PODA-LIVE-READINESS-TEST" };
}

function quotaSnapshot(): QuotaSnapshot {
	return {
		source: "commandcode",
		harness: "commandcode",
		billingModel: "subscription",
		plan: "experimental",
		meters: {
			commandcode: {
				id: "commandcode",
				label: "CommandCode",
				windows: {
					"5h": { remainingPercent: 82, resetsAt: new Date(Date.now() + 3600_000).toISOString(), resetsInSeconds: 3600, windowSeconds: 18_000 },
					week: { remainingPercent: 64, resetsAt: new Date(Date.now() + 86_400_000).toISOString(), resetsInSeconds: 86_400, windowSeconds: 604_800 },
				},
			},
		},
		capturedAt: new Date().toISOString(),
		stale: false,
		unknownReason: null,
	};
}

function liveSpec() {
	const verifier = tempVerifierRepo();
	const workspace = mkdtempSync(join(tmpdir(), "poda-live-workspace-"));
	writeFileSync(join(workspace, "input.txt"), "PODA LIVE MINIMAL D0\n", "utf8");
	const spec = buildPodaMinimalLiveMissionSpec({
		verifierRepoRoot: verifier.root,
		approvedRevisionRef: verifier.ref,
		approvedRevisionSha: verifier.sha,
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir: "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent",
		workspaceSourceDir: workspace,
		nonce: "test-nonce-0001",
		operatorId: "operator-test",
		authorizationReference: "P07.5-LIVE-READINESS-TEST",
		activation: null,
	});
	return { spec, verifier, workspace };
}

const fakeBuildIdentity: PodaBuildIdentity = {
	schemaVersion: 1,
	revisionSha: "b".repeat(40),
	treeStatus: "clean",
	entryPoint: "dist/src/cli.js",
	entrySha256: "c".repeat(64),
	artifactManifestSha256: "d".repeat(64),
	buildId: "e".repeat(64),
	fileCount: 1,
	nodeVersion: "v24",
	generatedAt: "2026-12-15T00:00:00.000Z",
};

function validActivation(): { envelope: PodaLiveActivationEnvelope; quota: QuotaSnapshot; spec: ReturnType<typeof liveSpec>["spec"] } {
	const { spec } = liveSpec();
	const quota = quotaSnapshot();
	const envelope = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: PODA_LIVE_MINIMAL_POLICY,
		runId: "run-readiness-1",
		operatorId: "operator-test",
		authorizationReference: "P07.5-LIVE-READINESS-TEST",
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel: "cc-experimental",
		credentialFingerprintSha256: sha256("fake-experimental-credential"),
		build: buildIdentityAsExpected(fakeBuildIdentity),
		quotaSnapshot: quota,
		activationArtifactSha256: "a".repeat(64),
	});
	return { envelope, quota, spec };
}

test("P07.5 live readiness refuses env-only authorization and accepts only a fully bound fresh activation", () => {
	const { envelope, quota, spec } = validActivation();
	const ev = evaluatePodaLiveReadiness({
		envelope,
		missionContract: spec.missionContract,
		policy: PODA_LIVE_MINIMAL_POLICY,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		quotaSnapshot: quota,
		brokerCredentialPresent: true,
		workerEnvKeys: [],
		brokerEnvKeys: [],
		buildIdentity: fakeBuildIdentity,
	});
	assert.equal(ev.allowed, true, ev.reasons.join("; "));
	assert.equal(ev.checks.authorization_source_is_artifact, true);
	assert.equal(ev.checks.egress_exact, true);
	assert.equal(ev.checks.credential_broker_only, true);
	assert.equal(ev.checks.quota_fresh, true);

	const envOnly = evaluatePodaLiveReadiness({
		envelope: null,
		missionContract: spec.missionContract,
		policy: PODA_LIVE_MINIMAL_POLICY,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		quotaSnapshot: quota,
		brokerCredentialPresent: true,
		workerEnvKeys: [],
		brokerEnvKeys: [],
		buildIdentity: fakeBuildIdentity,
	});
	assert.equal(envOnly.allowed, false);
	assert.ok(envOnly.reasons.some((reason) => /environment flag alone is not authorization/.test(reason)));

	const wrongHash = evaluatePodaLiveReadiness({
		envelope: { ...envelope, missionContractSha256: "0".repeat(64) },
		missionContract: spec.missionContract,
		policy: PODA_LIVE_MINIMAL_POLICY,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		quotaSnapshot: quota,
		brokerCredentialPresent: true,
		workerEnvKeys: [],
		brokerEnvKeys: [],
		buildIdentity: fakeBuildIdentity,
	});
	assert.equal(wrongHash.allowed, false);
	assert.ok(wrongHash.reasons.some((reason) => /missionContractSha256/.test(reason)));

	const staleQuota = evaluatePodaLiveReadiness({
		envelope: { ...envelope, quota: { ...envelope.quota, stale: true, capturedAt: new Date(0).toISOString() } },
		missionContract: spec.missionContract,
		policy: PODA_LIVE_MINIMAL_POLICY,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		quotaSnapshot: { ...quota, stale: true },
		brokerCredentialPresent: true,
		workerEnvKeys: [],
		brokerEnvKeys: [],
		buildIdentity: fakeBuildIdentity,
	});
	assert.equal(staleQuota.allowed, false);

	const opencodeLeak = evaluatePodaLiveReadiness({
		envelope,
		missionContract: spec.missionContract,
		policy: PODA_LIVE_MINIMAL_POLICY,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		quotaSnapshot: quota,
		brokerCredentialPresent: true,
		workerEnvKeys: ["OPENCODE_API_KEY"],
		brokerEnvKeys: [],
		buildIdentity: fakeBuildIdentity,
	});
	assert.equal(opencodeLeak.allowed, false);
	assert.ok(opencodeLeak.reasons.some((reason) => /worker environment contains/.test(reason)));
});

test("P07.5 provider usage and egress normalization never fabricate unknown values", () => {
	const observation = parsePodaProviderUsage([
		{ id: "resp-1", provider: "commandcode", model: "deepseek/deepseek-v4.1-flash" },
		{ usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40 } } },
	]);
	assert.equal(observation.observed, true);
	assert.equal(observation.inputTokens, 120);
	assert.equal(observation.cachedInputTokens, 40);
	assert.equal(observation.outputTokens, 30);
	assert.equal(observation.totalTokens, 150);
	assert.equal(observation.responseId, "resp-1");
	assert.equal(validatePodaProviderIdentityEcho({
		observation,
		expectedProvider: "commandcode",
		expectedModelAlias: "deepseek/deepseek-v4.1-flash",
	}).valid, true);
	const unknown = parsePodaProviderUsage([{ id: "resp-2" }]);
	assert.equal(unknown.observed, false);
	assert.equal(unknown.inputTokens, null);
	assert.equal(unknown.cachedInputTokens, null);
	assert.equal(unknown.outputTokens, null);
	assert.equal(isAllowedPodaEgressHost("api.commandcode.ai", 443), true);
	assert.equal(isAllowedPodaEgressHost("api.commandcode.ai", 80), false);
	assert.equal(isAllowedPodaEgressHost("example.com", 443), false);
});

test("P07.5 first mission contract is executable in shape but inactive, and the prepared runtime refuses it before Docker", async () => {
	const verifier = tempVerifierRepo();
	const workspace = mkdtempSync(join(tmpdir(), "poda-first-workspace-"));
	for (const [path, content] of Object.entries({
		"package.json": "{}",
		"tsconfig.json": "{}",
		"src/poda/poda-observer-contract.ts": "export {};\n",
		"src/poda/poda-event-journal.ts": "export {};\n",
	})) {
		const target = join(workspace, path);
		mkdirSync(join(target, ".."), { recursive: true });
		writeFileSync(target, content, "utf8");
	}
	const spec = buildPodaObserverFirstMissionSpec({
		verifierRepoRoot: verifier.root,
		approvedRevisionRef: verifier.ref,
		approvedRevisionSha: verifier.sha,
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		observerAcceptanceArtifactPath: "src/poda/verifier/p07-5-observer-acceptance.cjs",
		piPackageDir: "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent",
		dependencySourceDir: join(process.cwd(), "node_modules"),
		workspaceSourceDir: workspace,
		operatorId: "operator-test",
		authorizationReference: "P07.5-FIRST-TEST",
		activation: null,
	});
	assert.equal(validatePodaMissionContract(spec.missionContract).valid, true);
	assert.ok(spec.missionContract.acceptanceCriteria.length >= 6);
	assert.deepEqual(
		spec.verification.criteria.requiredFiles.map((file) => file.path),
		PODA_OBSERVER_REQUIRED_FILES.map((file) => file.path),
	);
	assert.ok(spec.verification.criteria.requiredFiles.every((file) => (file.minBytes ?? 0) > 0));
	assert.equal(spec.verification.criteria.commands.length, 3);
	assert.equal(spec.verification.protectedArtifacts?.[0]?.targetName, "observer-acceptance.cjs");
	assert.equal(spec.missionContract.dataClass, "D0");
	assert.equal(spec.upstream.mode, "real_provider");
	assert.equal(spec.upstream.activation, null);

	const rejected = await runPodaV01Mission({
		spec,
		operatorId: "operator-test",
		authorizationReference: "P07.5-FIRST-TEST",
		missionRootDir: mkdtempSync(join(tmpdir(), "poda-first-missions-")),
	});
	assert.equal(rejected.status, "rejected");
	if ("dockerUsed" in rejected) {
		assert.equal(rejected.dockerUsed, false);
		assert.ok(rejected.reasons.some((reason) => /external operator authorization and activation artifacts/.test(reason)));
	}
});

test("P07.5 observer workspace closure builds with read-only dependencies and excludes protected verifiers", async (t) => {
	const version = await runDocker(["version", "--format", "{{.Server.Version}}"]);
	if (version.code !== 0) return t.skip("Docker daemon unavailable");
	const output = mkdtempSync(join(tmpdir(), "poda-observer-workspace-"));
	const sanitized = buildPodaSanitizedWorkspace({
		sourceRepoRoot: process.cwd(),
		outputDir: join(output, "workspace"),
		plan: PODA_OBSERVER_WORKSPACE_PLAN,
	});
	assert.equal(sanitized.valid, true, sanitized.reasons.join("; "));
	assert.equal(sanitized.derivedDataClass, "D0");
	assert.equal(sanitized.copiedFiles.some((file) => file.includes("verifier")), false);
	assert.ok(sanitized.copiedFiles.includes("src/poda/poda-observer-contract.ts"));
	assert.ok(sanitized.copiedFiles.includes("src/poda/poda-event-journal.ts"));
	const preflight = await runPodaObserverWorkspacePreflight({
		workspaceDir: sanitized.outputDir,
		dependencySourceDir: join(process.cwd(), "node_modules"),
		missionDir: join(output, "preflight"),
	});
	assert.equal(preflight.dependencyPresent, true);
	assert.equal(preflight.buildPassed, true, `exit=${preflight.exitCode}`);
	assert.equal(preflight.inspect?.user, "1000:1000");
	assert.equal(preflight.inspect?.networkMode, "none");
	assert.equal(preflight.inspect?.readonlyRootfs, true);
	assert.ok(preflight.inspect?.mounts.some((mount) => mount.destination === "/workspace/node_modules" && mount.readOnly));
	assert.equal(preflight.containerRemoved, true);
	assert.equal(preflight.leftoversFound, false);
	assert.equal(preflight.baseFiles.some((file) => file.startsWith("src/poda/verifier/")), false);
});

test("P07.5 protected observer acceptance rejects empty, hardcoded and incomplete output but accepts a correct minimal contract", () => {
	const acceptance = require(join(process.cwd(), "src", "poda", "verifier", "p07-5-observer-acceptance.cjs")) as {
		evaluateObserverModule: (candidate: unknown, tag: string) => { passed: boolean; reasons: string[] };
	};

	const empty = acceptance.evaluateObserverModule({}, "empty");
	assert.equal(empty.passed, false);
	assert.ok(empty.reasons.some((reason) => /missing export/.test(reason)));

	const hardcoded = {
		buildObserverView: () => ({
			schemaVersion: 1,
			missionId: "fixed-mission",
			status: "running",
			topBar: { executorCount: 1, sessionCount: 1, costs: { accumulatedApiEquivalentUsd: { known: true, value: 1 }, realSpendUsd: { known: false, value: null }, quotaRemainingPct: { known: false, value: null }, quotaResetAt: { known: false, value: null } } },
			conversation: [{ role: "assistant", text: "fixed response" }],
			agents: [{ executorId: "fixed-executor", sessionId: "fixed-session", status: "running", publicResponses: ["fixed response"], tools: [] }],
			sideCards: ["quotas", "tokens", "cache", "memory", "cerebelo", "pellizco"].map((id) => ({ id, title: id, collapsed: false, lines: [] })),
			inferenceConsumedByObserver: false,
		}),
		applyJournalEvent: (view: unknown) => view,
		renderObserverTerminal: () => "PODA OBSERVER fixed-executor fixed response quotas tokens cache memory cerebelo pellizco API-equivalent Real spend quota unknown",
		renderObserverHtml: () => "fixed-executor fixed response " + ["quotas", "tokens", "cache", "memory", "cerebelo", "pellizco"].map((id) => `data-card="${id}"`).join(" "),
	};
	const fixed = acceptance.evaluateObserverModule(hardcoded, "hardcoded-tag");
	assert.equal(fixed.passed, false);

	const minimal = {
		buildObserverView: (input: any) => ({
			schemaVersion: 1,
			missionId: input.missionId,
			status: input.status,
			topBar: {
				executorCount: input.agents.length,
				sessionCount: input.agents.filter((agent: any) => agent.sessionId).length,
				costs: input.costs,
			},
			conversation: input.events
				.filter((event: any) => event.type === "executor_response")
				.map((event: any) => ({ role: "assistant", text: String(event.data.summary || "") })),
			agents: input.agents,
			sideCards: ["quotas", "tokens", "cache", "memory", "cerebelo", "pellizco"].map((id) => ({
				id,
				title: id,
				collapsed: nilOrFalse(id),
				lines: [],
			})),
			inferenceConsumedByObserver: false,
		}),
		applyJournalEvent: (view: any, event: any) => {
			if (event.type !== "tool_event") return view;
			const agents = view.agents.map((agent: any, index: number) =>
				index === 0 ? { ...agent, tools: [...agent.tools, { toolName: event.data.toolName, path: event.data.path, isError: Boolean(event.data.isError) }] } : agent,
			);
			return { ...view, agents };
		},
		renderObserverTerminal: (view: any) => {
			const costs = view.topBar.costs;
			const unknown = (value: any) => (value && value.known ? String(value.value) : "unknown");
			return [
				"PODA OBSERVER",
				...view.agents.map((agent: any) => agent.executorId + " " + agent.publicResponses.join(" ") + " " + agent.tools.map((tool: any) => tool.toolName).join(" ")),
				"API-equivalent " + unknown(costs.accumulatedApiEquivalentUsd),
				"Real spend " + unknown(costs.realSpendUsd),
				"Quota " + unknown(costs.quotaRemainingPct),
				...["quotas", "tokens", "cache", "memory", "cerebelo", "pellizco"],
			].join("\n");
		},
		renderObserverHtml: (view: any) =>
			["quotas", "tokens", "cache", "memory", "cerebelo", "pellizco"].map((id) => `<section data-card="${id}">${id}</section>`).join("") +
			view.agents.map((agent: any) => agent.executorId + " " + agent.publicResponses.join(" ")).join(" "),
	};
	const valid = acceptance.evaluateObserverModule(minimal, "minimal-tag");
	assert.equal(valid.passed, true, valid.reasons.join("; "));
});

test("P07.5 protected evaluator rejects an empty required file even when commands exit zero", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-evaluator-empty-"));
	const inputPath = join(root, "input.json");
	const outputPath = join(root, "output.json");
	const input = {
		schemaVersion: 1,
		missionId: "empty-delivery",
		criteria: {
			schemaVersion: 1,
			missionId: "empty-delivery",
			authorizedPaths: [],
			requiredFiles: [{ path: "observer.ts", minBytes: 100 }],
			commands: [{ id: "build", command: "node", args: ["--version"] }],
		},
		candidateResult: {
			schemaVersion: 1,
			runnerSha256: "0".repeat(64),
			commands: [{ id: "build", exitCode: 0, timedOut: false }],
			isolation: {
				uid: 1000,
				rootWritable: false,
				oracleReadable: false,
				protectedReadable: false,
				verifierCriteriaReadable: false,
				networkReachable: false,
				dockerSocketAccessible: false,
				otherArmMemoryReadable: false,
				generalMemoryReadable: false,
				realEngramStoreReadable: false,
				noNewPrivs: "1",
				seccomp: "2",
				capEff: "0000000000000000",
			},
		},
		workspaceManifest: { "observer.ts": { sha256: sha256(""), sizeBytes: 0 } },
		changedFiles: [],
	};
	writeFileSync(inputPath, JSON.stringify(input), "utf8");
	const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
	const run = spawnSync(
		process.execPath,
		[join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"), inputPath, outputPath],
		{ encoding: "utf8" },
	);
	assert.notEqual(run.status, 0);
	const verdict = JSON.parse(readFileSync(outputPath, "utf8")) as { passed: boolean; reasons: string[] };
	assert.equal(verdict.passed, false);
	assert.ok(verdict.reasons.some((reason) => /too small \(empty\/incomplete\)/.test(reason)));
});

function nilOrFalse(id: string): boolean {
	return id === "memory" ? false : false;
}
