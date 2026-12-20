import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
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
	PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST,
	PODA_OBSERVER_REQUIRED_FILES,
	PODA_OBSERVER_WORKSPACE_PLAN,
} from "../src/poda/p07-5-first-mission.js";
import { buildPodaSanitizedWorkspace } from "../src/poda/p07-5-sanitized-workspace.js";
import { podaMissionSandboxAvailable } from "../src/poda/sandbox/windows-sandbox.js";
import { runPodaObserverWorkspacePreflight } from "../src/poda/p07-5-workspace-preflight.js";
import { evaluatePodaPreTurnBudgetGuard, runPodaV01Mission } from "../src/poda/p07-5-mission-runtime.js";
import { validatePodaMissionContract } from "../src/poda/poda-mission-contract.js";
import { runDocker } from "../src/lab.js";
import type { QuotaSnapshot } from "../src/types.js";
import { podaDockerProbe } from "./poda-docker-probe.js";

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
		"p07-5-observer-candidate-worker.cjs",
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
		observerWorkerArtifactPath: "src/poda/verifier/p07-5-observer-candidate-worker.cjs",
		observerObservationArtifactPath: "src/poda/verifier/p07-5-observer-observation.cjs",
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
	assert.equal(spec.verification.protectedArtifacts?.[1]?.targetName, "p07-5-observer-candidate-worker.cjs");
	assert.equal(spec.verification.protectedArtifacts?.[2]?.targetName, "p07-5-observer-observation.cjs");
	assert.ok((spec.verification.criteria.observerAcceptance?.requiredSections.length ?? 0) >= 12);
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

test("P07.5 observer mission prepare aligns copied docs/allowlist and verificationCommands with the executable --tag spec", () => {
	const output = mkdtempSync(join(tmpdir(), "poda-observer-prepare-align-"));
	const run = spawnSync(
		process.execPath,
		[
			join(process.cwd(), "dist", "src", "cli.js"),
			"poda",
			"mission",
			"prepare",
			"--approved-revision",
			"a".repeat(40),
			"--source",
			process.cwd(),
			"--dependencies",
			join(process.cwd(), "node_modules"),
			"--pi-package",
			"C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent",
			"--output",
			output,
			"--json",
		],
		{ encoding: "utf8", timeout: 60_000 },
	);
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	const plan = JSON.parse(readFileSync(join(output, "poda-first-selfdev-readonly-observer.plan.json"), "utf8")) as {
		verificationCommands: string[];
		sanitizedWorkspace: { valid: boolean; copiedFiles: string[] };
	};
	assert.equal(plan.sanitizedWorkspace.valid, true);
	assert.ok(plan.verificationCommands.some((command) => command.includes("--tag {{RANDOM_TAG}}")));
	const copiedDoc = readFileSync(join(output, "workspace", "docs", "poda", "poda-mission-contract.md"), "utf8");
	assert.match(copiedDoc, /Current allowlist \(`PODA_OBSERVER_WORKSPACE_PLAN`\)/);
	assert.match(copiedDoc, /package\.json.*tsconfig\.json.*poda-observer-contract\.ts.*poda-event-journal\.ts/);
	const spec = JSON.parse(readFileSync(join(output, "poda-first-selfdev-readonly-observer.mission.json"), "utf8")) as {
		verification: { criteria: { commands: Array<{ id: string; args: string[] }>; observerAcceptance: { requiredSections: string[] } } };
	};
	assert.ok(spec.verification.criteria.commands.some((command) => command.id === "observer-protected-acceptance" && command.args.includes("{{RANDOM_TAG}}")));
	assert.ok(spec.verification.criteria.observerAcceptance.requiredSections.includes("backpacks"));
});

test("P07.5 mission prepare picks PODA's sandbox where it exists, keeps a Docker spec as it was, and refuses another isolation", () => {
	const prepare = (...extra: string[]) => {
		const output = mkdtempSync(join(tmpdir(), "poda-prepare-isolation-"));
		const run = spawnSync(
			process.execPath,
			[
				join(process.cwd(), "dist", "src", "cli.js"),
				"poda", "mission", "prepare",
				"--approved-revision", "a".repeat(40),
				"--source", process.cwd(),
				"--dependencies", join(process.cwd(), "node_modules"),
				"--pi-package", join(tmpdir(), "pi-package-not-needed"),
				"--output", output,
				"--json",
				...extra,
			],
			{ encoding: "utf8", timeout: 60_000 },
		);
		const file = join(output, "poda-first-selfdev-readonly-observer.mission.json");
		return { run, spec: run.status === 0 ? (JSON.parse(readFileSync(file, "utf8")) as { isolation?: string }) : null };
	};
	const docker = prepare("--isolation", "docker");
	assert.equal(docker.run.status, 0, `${docker.run.stdout}\n${docker.run.stderr}`);
	assert.equal("isolation" in docker.spec!, false, "a Docker spec keeps the fields, and so the hashes, it always had");
	const byDefault = prepare();
	assert.equal(byDefault.run.status, 0, `${byDefault.run.stdout}\n${byDefault.run.stderr}`);
	assert.equal(byDefault.spec!.isolation, podaMissionSandboxAvailable() ? "poda-sandbox" : undefined);
	const other = prepare("--isolation", "vm");
	assert.notEqual(other.run.status, 0);
	assert.match(`${other.run.stdout}${other.run.stderr}`, /--isolation must be docker or poda-sandbox/);
	// A flag with no value is a mistake, not a request for the default.
	const empty = spawnSync(process.execPath, [join(process.cwd(), "dist", "src", "cli.js"), "poda", "mission", "prepare-live", "--approved-revision", "a".repeat(40), "--output", mkdtempSync(join(tmpdir(), "poda-prepare-empty-")), "--isolation", "--json"], { encoding: "utf8", timeout: 60_000 });
	assert.notEqual(empty.status, 0);
	assert.match(`${empty.stdout}${empty.stderr}`, /not nothing/);
	// What the operator approves says where it runs.
	const live = mkdtempSync(join(tmpdir(), "poda-prepare-live-sandbox-"));
	const run = spawnSync(process.execPath, [join(process.cwd(), "dist", "src", "cli.js"), "poda", "mission", "prepare-live", "--approved-revision", "a".repeat(40), "--pi-package", join(tmpdir(), "pi-package-not-needed"), "--output", live, "--isolation", "poda-sandbox", "--json"], { encoding: "utf8", timeout: 60_000 });
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	const contract = (JSON.parse(readFileSync(join(live, "poda-live-minimal-d0.mission.json"), "utf8")) as { missionContract: { objective: string; acceptanceCriteria: string[] } }).missionContract;
	const text = [contract.objective, ...contract.acceptanceCriteria].join("\n");
	assert.doesNotMatch(text, /Docker|containers/i);
	assert.match(text, /PODA's sandbox/);
});

test("P07.5 cumulative pre-turn budget guard stops exhausted turns/processes/tokens/events", () => {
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
	const baseUsage = {
		turnsStarted: 0,
		generativeProcesses: 0,
		grossTokens: 0,
		newTokens: 0,
		wallClockMs: 0,
		nativeActivityEvents: 0,
	};
	assert.deepEqual(evaluatePodaPreTurnBudgetGuard(baseUsage, budget), []);
	assert.deepEqual(evaluatePodaPreTurnBudgetGuard({ ...baseUsage, turnsStarted: 1 }, { ...budget, maxTurns: 1 }), ["block.maxTurns reached (1/1)"]);
	assert.deepEqual(evaluatePodaPreTurnBudgetGuard({ ...baseUsage, generativeProcesses: 8 }, budget), ["block.maxGenerativeProcesses reached (8/8)"]);
	assert.deepEqual(evaluatePodaPreTurnBudgetGuard({ ...baseUsage, grossTokens: 400_000 }, budget), ["block.maxGrossTokens reached (400000/400000)"]);
	assert.deepEqual(evaluatePodaPreTurnBudgetGuard({ ...baseUsage, newTokens: 80_000 }, budget), ["block.maxNewTokens reached (80000/80000)"]);
	assert.deepEqual(evaluatePodaPreTurnBudgetGuard({ ...baseUsage, wallClockMs: 900_000 }, budget), ["block.maxWallClockMs reached (900000/900000)"]);
	assert.deepEqual(evaluatePodaPreTurnBudgetGuard({ ...baseUsage, nativeActivityEvents: 120 }, budget), ["block.maxNativeActivityEvents reached (120/120)"]);
});

test("P07.5 observer workspace closure builds with read-only dependencies and excludes protected verifiers", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip(version.out);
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
			sealedByRunner: true,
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
				allOtherProcessesTerminated: true,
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

test("H09 observer prepare links operator/authorization, emits activation template and definitive hashes, and uses a distinct observer policy", () => {
	const output = mkdtempSync(join(tmpdir(), "poda-observer-prepare-h09-"));
	const run = spawnSync(
		process.execPath,
		[
			join(process.cwd(), "dist", "src", "cli.js"),
			"poda",
			"mission",
			"prepare",
			"--approved-revision",
			"a".repeat(40),
			"--source",
			process.cwd(),
			"--dependencies",
			join(process.cwd(), "node_modules"),
			"--pi-package",
			"C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent",
			"--operator",
			"operator-h09",
			"--authorize",
			"P07.5-H09-OFFLINE",
			"--output",
			output,
			"--json",
		],
		{ encoding: "utf8", timeout: 60_000 },
	);
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	const planPath = join(output, "poda-first-selfdev-readonly-observer.plan.json");
	const missionPath = join(output, "poda-first-selfdev-readonly-observer.mission.json");
	const activationPath = join(output, "poda-first-selfdev-readonly-observer.activation-template.json");
	const plan = JSON.parse(readFileSync(planPath, "utf8")) as {
		status: string;
		operatorLinked: boolean;
		operatorId: string;
		authorizationReference: string;
		policy: { policyVersion: string; observerIsReadOnly: boolean; observerConsumesInference: boolean };
		missionSpecSha256: string;
		activationTemplateSha256: string;
		activationTemplateFile: string;
		submitCommand: string;
		offlineRehearsalScript: string;
		offlineRehearsalNote: string;
		supervisedCycle: { enabled: boolean; earlyFinishOnPass: boolean; controllerRunsProtectedCommands: boolean };
		outputLimit: { maxOutputTokensPerRequest: number; scope: string };
		reasoningProfile: {
			profileId: string;
			requestedEffort: string;
			requested: { effort: string; wireParameter: { field: string; value: string; status: string } | null };
			capabilities: {
				unknown: string[];
				verified: {
					endpointReasoningEffortAcceptance: string;
					effectiveEffortObservability: string;
					endpointObservationEvidence?: {
						effectiveInternalEffort?: string;
						generalModelReasoningCapabilityDemonstrated?: boolean;
						otherEffortValuesTested?: boolean;
						preservedEvidenceManifestSha256?: string;
					} | null;
				};
			};
		};
		workUnitPlan: {
			plannedTurns: number;
			maxAttempts: number;
			strategy: string;
			turns: Array<{ workUnit: number; promptBytes: number }>;
		};
		uiDecisions: {
			visualSpecification: {
				concept: string;
				layout: { mainAreaWidthApproxPct: number; sidePanelWidthApproxPct: number };
				aesthetic: { background: string; borders: string; typography: string };
				visualReview: { humanUsabilityApprovalRequired: boolean; separateFromFunctionalVerdict: boolean };
			};
		};
	};
	const spec = JSON.parse(readFileSync(missionPath, "utf8")) as {
		authorization: { operatorId: string; authorizationReference: string };
		missionContract: {
			independentVerifier: { approvedRevisionRef: string; approvedRevisionSha: string };
		};
		turns: Array<{
			prompt: string;
			workUnitId?: string;
			criterionRef?: string | null;
			partialCriteria?: readonly { id: string }[];
		}>;
		contextAdministration?: { enabled: boolean; defaultMinimumOutputTokens?: number | null } | null;
		supervisedCycle: { enabled: boolean; maxAttempts: number };
		upstream: { policy: { policyVersion: string; observerIsReadOnly: boolean } };
		executor: {
			tools: string[];
			maxOutputTokensPerRequest: number;
			reasoning: {
				profileId: string;
				requested: { effort: string; wireParameter: { field: string; value: string; status: string } | null };
				capabilities: {
					verified: {
						endpointReasoningEffortAcceptance: string;
						effectiveEffortObservability: string;
						endpointObservationEvidence?: {
							effectiveInternalEffort?: string;
							generalModelReasoningCapabilityDemonstrated?: boolean;
							otherEffortValuesTested?: boolean;
							preservedEvidenceManifestSha256?: string;
						} | null;
					};
					unknown: string[];
				};
				pi: { modelReasoningFlag: boolean; compat: { supportsReasoningEffort: boolean; thinkingFormat: string } };
			};
		};
		verification: { criteria: { commands: Array<{ id: string; stage?: string }> } };
	};
	const activation = JSON.parse(readFileSync(activationPath, "utf8")) as {
		operatorId: string;
		authorizationReference: string;
		missionContractSha256: string;
		budgetSha256: string;
		policySha256: string;
	};
	assert.equal(plan.status, "prepared_inactive_ready_for_activation");
	assert.equal(plan.operatorLinked, true);
	assert.equal(plan.operatorId, "operator-h09");
	assert.equal(plan.authorizationReference, "P07.5-H09-OFFLINE");
	assert.equal(plan.policy.policyVersion, "poda-observer-readonly/v1");
	assert.notEqual(plan.policy.policyVersion, PODA_LIVE_MINIMAL_POLICY.policyVersion);
	assert.equal(plan.policy.observerIsReadOnly, true);
	assert.equal(plan.policy.observerConsumesInference, false);
	assert.equal(plan.missionSpecSha256, sha256(readFileSync(missionPath)));
	assert.equal(plan.activationTemplateSha256, sha256(readFileSync(activationPath)));
	assert.equal(plan.activationTemplateFile, activationPath);
	assert.equal(spec.authorization.operatorId, "operator-h09");
	assert.equal(spec.authorization.authorizationReference, "P07.5-H09-OFFLINE");
	assert.equal(spec.upstream.policy.policyVersion, "poda-observer-readonly/v1");
	assert.equal(spec.upstream.policy.observerIsReadOnly, true);
	assert.equal(spec.supervisedCycle.enabled, true);
	assert.equal(spec.supervisedCycle.maxAttempts, 8);
	assert.equal(plan.supervisedCycle.earlyFinishOnPass, true);
	assert.equal(plan.supervisedCycle.controllerRunsProtectedCommands, true);
	assert.equal(spec.executor.maxOutputTokensPerRequest, PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST);
	assert.equal(spec.executor.maxOutputTokensPerRequest, 8192);
	assert.equal(plan.outputLimit.maxOutputTokensPerRequest, 8192);
	assert.match(plan.outputLimit.scope, /per_request_policy_ceiling_not_a_verified_model_capability/);
	assert.equal(spec.executor.reasoning.requested.effort, "off");
	assert.equal(spec.executor.reasoning.requested.wireParameter?.field, "reasoning_effort");
	assert.equal(spec.executor.reasoning.requested.wireParameter?.value, "off");
	assert.equal(spec.executor.reasoning.requested.wireParameter?.status, "verified_supported");
	assert.equal(spec.executor.reasoning.capabilities.verified.endpointReasoningEffortAcceptance, "supported");
	assert.equal(spec.executor.reasoning.capabilities.verified.effectiveEffortObservability, "unknown");
	assert.equal(spec.executor.reasoning.capabilities.verified.endpointObservationEvidence?.effectiveInternalEffort, "unknown");
	assert.equal(spec.executor.reasoning.capabilities.verified.endpointObservationEvidence?.generalModelReasoningCapabilityDemonstrated, false);
	assert.equal(spec.executor.reasoning.capabilities.verified.endpointObservationEvidence?.otherEffortValuesTested, false);
	assert.equal(
		spec.executor.reasoning.capabilities.verified.endpointObservationEvidence?.preservedEvidenceManifestSha256,
		"08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c",
	);
	assert.equal(spec.executor.reasoning.capabilities.unknown.includes("commandcode_endpoint_reasoning_effort_acceptance"), false);
	assert.ok(spec.executor.reasoning.capabilities.unknown.includes("commandcode_effective_effort_observability"));
	assert.ok(spec.executor.reasoning.capabilities.unknown.includes("commandcode_other_effort_value_acceptance"));
	assert.equal(spec.executor.reasoning.pi.modelReasoningFlag, true);
	assert.equal(spec.executor.reasoning.pi.compat.supportsReasoningEffort, true);
	assert.equal(spec.executor.reasoning.pi.compat.thinkingFormat, "openai");
	assert.equal(plan.reasoningProfile.profileId, spec.executor.reasoning.profileId);
	assert.equal(plan.reasoningProfile.requestedEffort, "off");
	assert.equal(spec.turns.length, 7);
	assert.equal(spec.turns.length <= spec.supervisedCycle.maxAttempts, true);
	assert.equal(plan.workUnitPlan.plannedTurns, 7);
	assert.equal(plan.workUnitPlan.maxAttempts, 8);
	assert.match(plan.workUnitPlan.strategy, /responsibility fragments/i);
	assert.match(plan.workUnitPlan.strategy, /incremental edit/i);
	assert.match(plan.workUnitPlan.strategy, /1 attempt reserved for corrective work/i);
	assert.equal(plan.workUnitPlan.turns.length, 7);
	assert.deepEqual(
		spec.turns.map((turn) => turn.workUnitId),
		[
			"observer-helpers",
			"observer-build-view",
			"observer-apply-event",
			"observer-render",
			"observer-html",
			"observer-index",
			"observer-tests",
		],
	);
	assert.equal(spec.turns.every((turn) => Array.isArray(turn.partialCriteria) && turn.partialCriteria.length > 0), true);
	assert.match(spec.turns[0].prompt, /Work unit 1 of 7/);
	assert.match(spec.turns[0].prompt, /small initial src\/poda\/observer\/observer-model\.ts/);
	assert.match(spec.turns[0].prompt, /pure helpers/i);
	assert.match(spec.turns[1].prompt, /Work unit 2 of 7/);
	assert.match(spec.turns[1].prompt, /buildObserverView/);
	assert.match(spec.turns[1].prompt, /incremental edit/i);
	assert.match(spec.turns[2].prompt, /Work unit 3 of 7/);
	assert.match(spec.turns[2].prompt, /applyJournalEvent/);
	assert.match(spec.turns[3].prompt, /Work unit 4 of 7/);
	assert.match(spec.turns[3].prompt, /observer-render\.ts/);
	assert.match(spec.turns[4].prompt, /Work unit 5 of 7/);
	assert.match(spec.turns[4].prompt, /observer-html\.ts/);
	assert.match(spec.turns[5].prompt, /Work unit 6 of 7/);
	assert.match(spec.turns[5].prompt, /index\.ts/);
	assert.match(spec.turns[6].prompt, /Work unit 7 of 7/);
	assert.match(spec.turns[6].prompt, /poda-observer\.test\.ts/);
	// Bounded reads: unit 1 reads a line range, never whole files or the mission-contract doc.
	assert.match(spec.turns[0].prompt, /read offset 1, limit 53/);
	assert.doesNotMatch(spec.turns[0].prompt, /Read src\/poda\/poda-observer-contract\.ts,/);
	assert.match(spec.turns[0].prompt, /do not read whole files/);
	assert.doesNotMatch(spec.turns[0].prompt, /fixture helper stubs/);
	assert.match(spec.turns[1].prompt, /read offset 31, limit 213/);
	assert.match(spec.turns[2].prompt, /read offset 31, limit 213/);
	// Renderers are built in stages (skeleton write, then edits by responsibility), never in one large write.
	for (const index of [3, 4]) {
		assert.match(spec.turns[index].prompt, /in stages by responsibility/);
		assert.match(spec.turns[index].prompt, /never emit the whole renderer in one call/);
		assert.doesNotMatch(spec.turns[index].prompt, /Use write for this single file/);
		assert.match(spec.turns[index].prompt, /read offset 281, limit 85/);
	}
	assert.match(plan.workUnitPlan.strategy, /line ranges/i);
	assert.match(plan.workUnitPlan.strategy, /in stages/i);
	assert.equal(spec.contextAdministration?.enabled, true);
	assert.equal(spec.contextAdministration?.defaultMinimumOutputTokens, 512);
	assert.match(plan.workUnitPlan.strategy, /avoid multiple large files|monolithic writes/i);
	assert.equal(
		spec.turns.every(
			(turn) =>
				/incremental edit|small edit/i.test(turn.prompt) ||
				/create (a small initial|src\/poda\/observer|test\/poda-observer)/i.test(turn.prompt),
		),
		true,
	);
	const visual = plan.uiDecisions.visualSpecification;
	assert.match(visual.concept, /PODA Cockpit operational panel in neon.*Gentle Shell/);
	assert.equal(visual.layout.mainAreaWidthApproxPct, 70);
	assert.equal(visual.layout.sidePanelWidthApproxPct, 30);
	assert.match(visual.aesthetic.background, /very dark navy/);
	assert.match(visual.aesthetic.borders, /thin violet/);
	assert.match(visual.aesthetic.typography, /legible monospace/);
	assert.equal(visual.visualReview.humanUsabilityApprovalRequired, true);
	assert.equal(visual.visualReview.separateFromFunctionalVerdict, true);
	assert.deepEqual(spec.executor.tools, ["read", "write", "edit"]);
	const allPrompts = spec.turns.map((turn) => turn.prompt).join("\n");
	assert.match(allPrompts, /PODA Cockpit operational panel in neon/);
	assert.match(allPrompts, /70%/);
	assert.match(allPrompts, /very dark navy/);
	assert.match(allPrompts, /thin violet/);
	assert.match(allPrompts, /monospace/);
	assert.match(allPrompts, /private reasoning/);
	assert.match(allPrompts, /existing cockpit|new cockpit|input area/);
	assert.match(
		readFileSync(join(output, "workspace", "docs", "poda", "poda-mission-contract.md"), "utf8"),
		/PODA Cockpit operational panel in neon/,
	);
	assert.equal(spec.turns.some((turn) => /Run the build and unit tests|protected acceptance, and report/.test(turn.prompt)), false);
	assert.ok(spec.verification.criteria.commands.some((command) => command.id === "typescript-build" && command.stage === "build"));
	assert.ok(spec.verification.criteria.commands.some((command) => command.id === "observer-unit-tests" && command.stage === "test"));
	assert.ok(spec.verification.criteria.commands.some((command) => command.id === "observer-protected-acceptance" && command.stage === "acceptance"));
	assert.equal(activation.operatorId, "operator-h09");
	assert.equal(activation.authorizationReference, "P07.5-H09-OFFLINE");
	assert.match(activation.missionContractSha256, /^[0-9a-f]{64}$/);
	assert.match(activation.budgetSha256, /^[0-9a-f]{64}$/);
	assert.match(activation.policySha256, /^[0-9a-f]{64}$/);
	assert.ok(plan.submitCommand.includes("--authorization-file"));
	assert.ok(plan.submitCommand.includes("--credential-stdin"));
	assert.ok(plan.submitCommand.includes("--follow"));
	assert.ok(plan.submitCommand.startsWith(`node "${join(process.cwd(), "dist", "src", "cli.js")}" poda mission run`));
	assert.equal(plan.submitCommand.includes("idu-pi"), false);
	assert.equal("offlineRehearsalCommand" in plan, false);
	assert.match(plan.offlineRehearsalScript, /run-observer-offline\.mjs/);
	assert.match(plan.offlineRehearsalNote, /real_provider.*offline-rehearsal/i);
	assert.equal(spec.missionContract.independentVerifier.approvedRevisionRef, "a".repeat(40));
	assert.equal(spec.missionContract.independentVerifier.approvedRevisionSha, "a".repeat(40));
});
