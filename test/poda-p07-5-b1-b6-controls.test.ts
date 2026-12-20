import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "../src/lab.js";
import {
	buildIdentityAsExpected,
	collectPodaBuildIdentity,
	verifyPodaBuildIdentity,
	type PodaBuildIdentity,
} from "../src/poda/p07-5-build-identity.js";
import {
	buildPodaLiveActivationTemplate,
	PODA_LIVE_MINIMAL_POLICY,
} from "../src/poda/p07-5-live-readiness.js";
import {
	buildPodaLiveAuthorization,
	computePodaSpecBindings,
	consumePodaLiveAuthorization,
	inspectPodaAuthorizationRegistry,
	resolvePodaCanonicalAuthorizationRegistryPath,
	verifyPodaLiveAuthorization,
} from "../src/poda/p07-5-live-authorization.js";
import { createPodaLiveBillingCycle } from "../src/poda/p07-5-live-billing.js";
import {
	classifyPodaLiveCleanup,
	evaluatePodaMinimalLiveAcceptance,
} from "../src/poda/p07-5-live-acceptance.js";
import {
	buildPodaMinimalLiveMissionSpec,
	PODA_MINIMAL_MAX_OUTPUT_TOKENS_PER_REQUEST,
	PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST,
} from "../src/poda/p07-5-first-mission.js";
import { startPodaOperationalBroker } from "../src/poda/p07-5-operational-broker.js";
import {
	PODA_DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST,
	PodaDockerPiExecutor,
	resolvePodaMaxOutputTokensPerRequest,
} from "../src/poda/p07-5-docker-pi-executor.js";
import { verifyPodaPiRetryDisabled } from "../src/poda/p07-5-pi-turn-core.js";
import { buildPodaCommandCodeReasoningProfile } from "../src/poda/p07-5-reasoning-profile.js";
import { runPodaV01Mission } from "../src/poda/p07-5-mission-runtime.js";
import type { QuotaSnapshot } from "../src/types.js";
import type { P051CommandCodeBillingGateResult } from "../src/poda/p05-1-continuity-pilot.js";
import { podaDockerProbe } from "./poda-docker-probe.js";
import { unwrapCmdExecutable } from "../src/cmdline.js";

const require = createRequire(import.meta.url);

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function tempVerifierRepo(): { root: string; sha: string; ref: string } {
	const root = mkdtempSync(join(tmpdir(), "poda-b1-b6-verifier-"));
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
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "artifacts"], { cwd: root });
	const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
	return { root, sha, ref: "PODA-B1-B6-TEST" };
}

const fakeBuild: PodaBuildIdentity = {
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

function quota(
	remaining5h: number,
	remainingWeek: number,
	capturedAt = new Date().toISOString(),
	resetsAt = new Date(Date.now() + 86_400_000).toISOString(),
	stale = false,
	resetsAt5h: string | null = resetsAt,
	windowResetOverride?: { fiveHour?: string | null; weekly?: string | null },
): QuotaSnapshot {
	return {
		source: "cmdc",
		harness: "commandcode",
		billingModel: "plan",
		plan: null,
		meters: {
			plan: {
				id: "plan",
				label: "credits",
				windows: {
					"5h": {
						remainingPercent: remaining5h,
						resetsAt: windowResetOverride && "fiveHour" in windowResetOverride ? windowResetOverride.fiveHour ?? null : resetsAt5h,
						resetsInSeconds: 3600,
						windowSeconds: 18_000,
					},
					week: {
						remainingPercent: remainingWeek,
						resetsAt: windowResetOverride && "weekly" in windowResetOverride ? windowResetOverride.weekly ?? null : resetsAt,
						resetsInSeconds: 86_400,
						windowSeconds: 604_800,
					},
				},
			},
		},
		capturedAt,
		stale,
		unknownReason: null,
	};
}

function gate(overrides: Partial<NonNullable<P051CommandCodeBillingGateResult["billing"]>> = {}, safe = true): P051CommandCodeBillingGateResult {
	const billing = {
		capturedAt: new Date().toISOString(),
		httpStatus: 200,
		purchasedCredits: 0,
		monthlyCredits: 30,
		freeCredits: 0,
		belowThreshold: false,
		windowLimitsLimited: true,
		fiveHourUsed: 2,
		fiveHourCap: 14,
		weeklyUsed: 5,
		weeklyCap: 35,
		...overrides,
	};
	return {
		safe,
		reason: safe ? null : "BILLING_GATE_FAIL_CLOSED",
		billing,
		remaining5hPct: 80,
		remainingWeeklyPct: 70,
	};
}

function makeSpecAndActivation() {
	const verifier = tempVerifierRepo();
	const workspace = mkdtempSync(join(tmpdir(), "poda-b1-b6-workspace-"));
	writeFileSync(join(workspace, "input.txt"), "PODA_LIVE_NONCE=nonce-abc\n", "utf8");
	const spec = buildPodaMinimalLiveMissionSpec({
		verifierRepoRoot: verifier.root,
		approvedRevisionRef: verifier.ref,
		approvedRevisionSha: verifier.sha,
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir: "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent",
		workspaceSourceDir: workspace,
		nonce: "nonce-abc",
		operatorId: "operator-test",
		authorizationReference: "P07.5-B1-B6-TEST",
		activation: null,
	});
	const credential = "fake-commandcode-credential-for-tests";
	const quotaSnap = quota(80, 70);
	const activation = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: spec.upstream.mode === "real_provider" ? spec.upstream.policy : null,
		runId: "run-b1-b6-1",
		operatorId: "operator-test",
		authorizationReference: "P07.5-B1-B6-TEST",
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel: "cc-experimental",
		credentialFingerprintSha256: sha256(credential),
		build: buildIdentityAsExpected(fakeBuild),
		quotaSnapshot: quotaSnap,
		activationArtifactSha256: "a".repeat(64),
	});
	const raw = Buffer.from(JSON.stringify(spec));
	const rawSha = sha256(raw);
	const now = Date.now();
	const authorization = buildPodaLiveAuthorization({
		spec,
		activation,
		rawSpecSha256: rawSha,
		authorizationId: "auth-b1-b6-1",
		runId: activation.runId,
		operatorId: "operator-test",
		authorizationReference: "P07.5-B1-B6-TEST",
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + 10 * 60_000).toISOString(),
		build: buildIdentityAsExpected(fakeBuild),
	});
	return { spec, activation, authorization, rawSha, credential, quotaSnap, specText: raw.toString("utf8") };
}

function verify(spec: unknown, activation: unknown, authorization: unknown, rawSha: string, credential = "fake-commandcode-credential-for-tests", overrides: Record<string, unknown> = {}) {
	return verifyPodaLiveAuthorization({
		spec: spec as never,
		rawSpecSha256: rawSha,
		authorization: authorization as never,
		activation: activation as never,
		operatorId: "operator-test",
		authorizationReference: "P07.5-B1-B6-TEST",
		buildIdentity: fakeBuild,
		quotaSnapshot: quota(80, 70),
		brokerCredentialPresent: true,
		credentialFingerprintSha256: sha256(credential),
		workerEnvKeys: [],
		brokerEnvKeys: [],
		...overrides,
	});
}

test("B4 build identity binds revision, manifest and clean tree and rejects stale/modified builds", () => {
	const repo = mkdtempSync(join(tmpdir(), "poda-build-identity-"));
	mkdirSync(join(repo, "dist", "src", "poda"), { recursive: true });
	writeFileSync(join(repo, "dist", "src", "cli.js"), "console.log('cli v1');\n", "utf8");
	writeFileSync(join(repo, "dist", "src", "poda", "mod.js"), "export const a = 1;\n", "utf8");
	execFileSync("git", ["init", "-q"], { cwd: repo });
	execFileSync("git", ["add", "."], { cwd: repo });
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "v1"], { cwd: repo });
	const v1 = collectPodaBuildIdentity({ repoRoot: repo });
	assert.equal(v1.treeStatus, "clean");
	const ok = verifyPodaBuildIdentity({ expected: buildIdentityAsExpected(v1), actual: v1 });
	assert.equal(ok.valid, true, ok.reasons.join("; "));

	writeFileSync(join(repo, "dist", "src", "poda", "mod.js"), "export const a = 2;\n", "utf8");
	const dirty = collectPodaBuildIdentity({ repoRoot: repo });
	assert.equal(dirty.treeStatus, "dirty");
	const dirtyCheck = verifyPodaBuildIdentity({ expected: buildIdentityAsExpected(v1), actual: dirty });
	assert.equal(dirtyCheck.valid, false);
	assert.ok(dirtyCheck.reasons.some((reason) => /worktree state is dirty/.test(reason)));

	execFileSync("git", ["add", "."], { cwd: repo });
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "v2"], { cwd: repo });
	const v2 = collectPodaBuildIdentity({ repoRoot: repo });
	assert.notEqual(v2.revisionSha, v1.revisionSha);
	const stale = verifyPodaBuildIdentity({ expected: buildIdentityAsExpected(v1), actual: v2 });
	assert.equal(stale.valid, false);
	assert.ok(stale.reasons.some((reason) => /revision differs|build identity differs|manifest differs/.test(reason)));
});

test("B5 independent authorization binds full spec bytes and rejects mutations, expiry, identity and reuse", async () => {
	const { spec, activation, authorization, rawSha, credential, specText } = makeSpecAndActivation();
	const base = verify(spec, activation, authorization, rawSha);
	assert.equal(base.allowed, true, base.reasons.join("; "));

	const rawMismatch = verify(spec, activation, authorization, sha256("different bytes"));
	assert.equal(rawMismatch.allowed, false);
	assert.ok(rawMismatch.reasons.some((reason) => /binding mismatch: specSha256|specCanonicalSha256/.test(reason)));

	const toolsMutated = { ...spec, executor: { ...spec.executor, tools: [...spec.executor.tools, "bash"] } };
	const toolsCheck = verify(toolsMutated, activation, authorization, rawSha);
	assert.equal(toolsCheck.allowed, false);
	assert.ok(toolsCheck.reasons.some((reason) => /toolsSha256/.test(reason)));

	const workspaceMutated = {
		...spec,
		workspace: { kind: "fixture", initialFiles: { "input.txt": "PODA_LIVE_NONCE=mutated\n" } },
	};
	const workspaceCheck = verify(workspaceMutated, activation, authorization, rawSha);
	assert.equal(workspaceCheck.allowed, false);
	assert.ok(workspaceCheck.reasons.some((reason) => /workspaceManifestSha256|specCanonicalSha256/.test(reason)));

	const verificationMutated = {
		...spec,
		verification: {
			...spec.verification,
			criteria: {
				...spec.verification.criteria,
				commands: [{ id: "changed", command: "node", args: ["--version"] }],
			},
		},
	};
	const verificationCheck = verify(verificationMutated, activation, authorization, rawSha);
	assert.equal(verificationCheck.allowed, false);
	assert.ok(verificationCheck.reasons.some((reason) => /verificationSha256/.test(reason)));

	const expired = { ...authorization, expiresAt: new Date(Date.now() - 1000).toISOString() };
	const expiredCheck = verify(spec, activation, expired, rawSha);
	assert.equal(expiredCheck.allowed, false);
	assert.ok(expiredCheck.reasons.some((reason) => /expired/.test(reason)));

	const runIdMismatch = verify(spec, activation, { ...authorization, runId: "different-run" }, rawSha);
	assert.equal(runIdMismatch.allowed, false);
	assert.ok(runIdMismatch.reasons.some((reason) => /RunId/.test(reason)));

	const operatorMismatch = verify(spec, activation, authorization, rawSha, credential, { operatorId: "other-operator" });
	assert.equal(operatorMismatch.allowed, false);
	assert.ok(operatorMismatch.reasons.some((reason) => /operator/.test(reason)));

	const envFlag = verify(spec, { ...activation, authorizationSource: "env_flag" }, authorization, rawSha);
	assert.equal(envFlag.allowed, false);
	assert.ok(envFlag.reasons.some((reason) => /approved activation artifact/.test(reason)));

	const fingerprintMismatch = verify(spec, activation, authorization, rawSha, "different-fake-credential");
	assert.equal(fingerprintMismatch.allowed, false);
	assert.ok(fingerprintMismatch.reasons.some((reason) => /credential fingerprint/.test(reason)));

	const operatorVerifierSpec = {
		...spec,
		verification: {
			...spec.verification,
			candidateExecutor: {
				kind: "operator_artifact" as const,
				artifactPath: "local.js",
				artifactSha256: "f".repeat(64),
			},
		},
	};
	const operatorVerifierRaw = Buffer.from(JSON.stringify(operatorVerifierSpec));
	const operatorVerifierAuth = buildPodaLiveAuthorization({
		spec: operatorVerifierSpec,
		activation,
		rawSpecSha256: sha256(operatorVerifierRaw),
		authorizationId: "auth-operator-verifier",
		runId: activation.runId,
		operatorId: "operator-test",
		authorizationReference: "P07.5-B1-B6-TEST",
		issuedAt: new Date().toISOString(),
		expiresAt: new Date(Date.now() + 600_000).toISOString(),
		build: buildIdentityAsExpected(fakeBuild),
	});
	const operatorVerifierCheck = verify(
		operatorVerifierSpec,
		activation,
		operatorVerifierAuth,
		sha256(operatorVerifierRaw),
	);
	assert.equal(operatorVerifierCheck.allowed, false);
	assert.ok(operatorVerifierCheck.reasons.some((reason) => /approved revision/.test(reason)));

	// Raw spec bytes must be the effective file bytes, not a reserialized object.
	assert.notEqual(sha256(specText), sha256(JSON.stringify(spec, null, 2)));

	const registry = join(mkdtempSync(join(tmpdir(), "poda-auth-registry-")), "registry.json");
	const first = await consumePodaLiveAuthorization({ authorization, registryPath: registry });
	assert.equal(first.consumed, true, first.reasons.join("; "));
	const second = await consumePodaLiveAuthorization({ authorization, registryPath: registry });
	assert.equal(second.consumed, false);
	assert.ok(second.reasons.some((reason) => /already used/.test(reason)));

	const concurrentAuth = { ...authorization, authorizationId: "auth-concurrent", runId: "run-concurrent" };
	const concurrentRegistry = join(mkdtempSync(join(tmpdir(), "poda-auth-registry-concurrent-")), "registry.json");
	const results = await Promise.all([
		consumePodaLiveAuthorization({ authorization: concurrentAuth, registryPath: concurrentRegistry }),
		consumePodaLiveAuthorization({ authorization: concurrentAuth, registryPath: concurrentRegistry }),
	]);
	assert.equal(results.filter((result) => result.consumed).length, 1);
});

test("B3 canonical authorization registry rejects overrides in real_provider and keeps offline replay/concurrency isolated", async () => {
	const { spec, authorization } = makeSpecAndActivation();
	const tempRoot = mkdtempSync(join(tmpdir(), "poda-registry-b3-"));
	const registryA = join(tempRoot, "registry-a.json");
	const registryB = join(tempRoot, "registry-b.json");

	// The primitive is intentionally registry-local; alternate temporary files can replay.
	const firstA = await consumePodaLiveAuthorization({ authorization, registryPath: registryA });
	const firstB = await consumePodaLiveAuthorization({ authorization, registryPath: registryB });
	assert.equal(firstA.consumed, true, firstA.reasons.join("; "));
	assert.equal(firstB.consumed, true, firstB.reasons.join("; "));

	// Concurrent consumption inside one canonical-equivalent registry remains single-use.
	const concurrentAuth = { ...authorization, authorizationId: "auth-b3-concurrent", runId: "run-b3-concurrent" };
	const concurrentRegistry = join(tempRoot, "registry-concurrent.json");
	const concurrent = await Promise.all([
		consumePodaLiveAuthorization({ authorization: concurrentAuth, registryPath: concurrentRegistry }),
		consumePodaLiveAuthorization({ authorization: concurrentAuth, registryPath: concurrentRegistry }),
	]);
	assert.equal(concurrent.filter((result) => result.consumed).length, 1);

	// CLI rejects --authorization-registry in real_provider mode before any credential/runtime work.
	const missionFile = join(tempRoot, "real.mission.json");
	writeFileSync(missionFile, JSON.stringify(spec, null, 2), "utf8");
	const cli = spawnSync(
		process.execPath,
		[
			join(process.cwd(), "dist", "src", "cli.js"),
			"poda",
			"mission",
			"run",
			"--mission",
			missionFile,
			"--authorize",
			"P07.5-B1-B6-TEST",
			"--operator",
			"operator-test",
			"--authorization-registry",
			registryA,
		],
		{ encoding: "utf8", timeout: 30_000 },
	);
	assert.equal(cli.status, 2);
	assert.match(`${cli.stderr ?? ""}${cli.stdout ?? ""}`, /authorization-registry is only permitted with explicit --offline-rehearsal/);

	// Runtime independently rejects the same override for real_provider before Docker/auth consumption.
	const runtimeRejected = await runPodaV01Mission({
		spec,
		operatorId: "operator-test",
		authorizationReference: "P07.5-B1-B6-TEST",
		missionRootDir: join(tempRoot, "missions"),
		authorizationRegistryPath: registryB,
	});
	assert.equal(runtimeRejected.status, "rejected");
	if ("dockerUsed" in runtimeRejected) {
		assert.equal(runtimeRejected.dockerUsed, false);
		assert.equal(runtimeRejected.executorLaunched, false);
	}
	assert.ok(runtimeRejected.reasons.some((reason) => /authorizationRegistryPath override is not permitted in real_provider mode/.test(reason)));
	assert.equal(existsSync(join(tempRoot, "missions")), false);
});

test("B3 live billing cycle enforces baseline, fresh before/after reads, reserves, caps and fail-closed gates", async () => {
	const limits = { max5hPp: 1, maxWeeklyPp: 0.5, reserve5hPct: 20, reserveWeeklyPct: 25, minMonthlyCreditsUsd: 5 };
	const weeklyReset = new Date(Date.now() + 4 * 86_400_000).toISOString();
	const observedShape = (remaining5h: number, remainingWeek: number) =>
		quota(remaining5h, remainingWeek, new Date().toISOString(), weeklyReset, false, null);
	const cycle = createPodaLiveBillingCycle({
		limits,
		accountLabel: "cc-experimental",
		credentialFingerprintSha256: sha256("fake"),
	});
	// LIVE 001 / P053 observed CommandCode shape: 5h percentages valid with no
	// resetAt, weekly percentages valid with an epoch-millisecond resetAt.
	const probes = [
		{ quota: observedShape(100, 96.83), gate: gate() },
		{ quota: observedShape(100, 96.83), gate: gate() },
		{ quota: observedShape(99.8, 96.73), gate: gate() },
		{ quota: observedShape(99.8, 96.73), gate: gate() },
	];
	let index = 0;
	const probe = async () => probes[Math.min(index++, probes.length - 1)]!;
	const start = await cycle.start(probe);
	assert.equal(start.ok, true, start.reasons.join("; "));
	assert.equal(start.snapshot.resetsAt5h, null);
	assert.equal(start.snapshot.resetsAtWeekly, weeklyReset);
	const before = await cycle.beforeTurn(1, probe);
	assert.equal(before.ok, true, before.reasons.join("; "));
	const after = await cycle.afterTurn(1, probe);
	assert.equal(after.ok, true, after.reasons.join("; "));
	assert.equal(after.delta5hPp, 0.2);
	assert.equal(after.deltaWeeklyPp, 0.1);
	const final = await cycle.finalize(probe);
	assert.equal(final.ok, true, final.reasons.join("; "));
	const evidence = cycle.evidence();
	assert.equal(evidence.ok, true, evidence.reasons.join("; "));
	assert.equal(evidence.baseline.resetsAt5h, null);
	assert.equal(evidence.baseline.resetsAtWeekly, weeklyReset);
	assert.equal(evidence.economicRisk.autoReloadStateVerifiable, false);
	assert.equal(evidence.accountCredentialFingerprintSha256, sha256("fake"));

	const missingWeeklyCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const missingWeekly = await missingWeeklyCycle.start(async () => ({
		quota: quota(100, 96.8, new Date().toISOString(), "ignored", false, null, { weekly: null }),
		gate: gate(),
	}));
	assert.equal(missingWeekly.ok, false);
	assert.ok(missingWeekly.reasons.some((reason) => /weekly quota reset window missing\/unparseable/.test(reason)));

	const invalidFiveCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const invalidFive = await invalidFiveCycle.start(async () => ({
		quota: quota(100, 96.8, new Date().toISOString(), weeklyReset, false, null, { fiveHour: "not-a-date" }),
		gate: gate(),
	}));
	assert.equal(invalidFive.ok, false);
	assert.ok(invalidFive.reasons.some((reason) => /5h quota reset window unparseable/.test(reason)));

	const missingFiveIncreaseCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const missingFiveIncreaseProbes = [
		{ quota: observedShape(80, 70), gate: gate() },
		{ quota: observedShape(80, 70), gate: gate() },
		{ quota: observedShape(80.5, 70), gate: gate() },
	];
	let missingFiveIndex = 0;
	const missingFiveProbe = async () =>
		missingFiveIncreaseProbes[Math.min(missingFiveIndex++, missingFiveIncreaseProbes.length - 1)]!;
	await missingFiveIncreaseCycle.start(missingFiveProbe);
	await missingFiveIncreaseCycle.beforeTurn(1, missingFiveProbe);
	const missingFiveIncreaseAfter = await missingFiveIncreaseCycle.afterTurn(1, missingFiveProbe);
	assert.equal(missingFiveIncreaseAfter.ok, false);
	assert.ok(missingFiveIncreaseAfter.reasons.some((reason) => /increased|reset ambiguous/.test(reason)));

	const weeklyChangedCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const changedReset = new Date(Date.now() + 5 * 86_400_000).toISOString();
	const weeklyChangedProbes = [
		{ quota: observedShape(80, 70), gate: gate() },
		{ quota: quota(80, 70, new Date().toISOString(), changedReset, false, null), gate: gate() },
	];
	let weeklyChangedIndex = 0;
	const weeklyChangedProbe = async () =>
		weeklyChangedProbes[Math.min(weeklyChangedIndex++, weeklyChangedProbes.length - 1)]!;
	await weeklyChangedCycle.start(weeklyChangedProbe);
	const weeklyChangedBefore = await weeklyChangedCycle.beforeTurn(1, weeklyChangedProbe);
	assert.equal(weeklyChangedBefore.ok, false);
	assert.ok(weeklyChangedBefore.reasons.some((reason) => /weekly quota reset window changed/.test(reason)));

	const fiveActivatedCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const fiveActivatedReset = new Date(Date.now() + 5 * 3600_000).toISOString();
	const fiveActivatedProbes = [
		{ quota: observedShape(100, 96.8), gate: gate() },
		{ quota: observedShape(100, 96.8), gate: gate() },
		{ quota: quota(99.8, 96.7, new Date().toISOString(), weeklyReset, false, null, { fiveHour: fiveActivatedReset }), gate: gate() },
	];
	let fiveActivatedIndex = 0;
	const fiveActivatedProbe = async () =>
		fiveActivatedProbes[Math.min(fiveActivatedIndex++, fiveActivatedProbes.length - 1)]!;
	await fiveActivatedCycle.start(fiveActivatedProbe);
	await fiveActivatedCycle.beforeTurn(1, fiveActivatedProbe);
	const fiveActivatedAfter = await fiveActivatedCycle.afterTurn(1, fiveActivatedProbe);
	assert.equal(fiveActivatedAfter.ok, true, fiveActivatedAfter.reasons.join("; "));
	assert.equal(fiveActivatedAfter.after?.resetsAt5h, fiveActivatedReset);

	const badGateCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const badGate = await badGateCycle.start(async () => ({
		quota: quota(80, 70),
		gate: gate({ purchasedCredits: 2 }, false),
	}));
	assert.equal(badGate.ok, false);
	assert.ok(badGate.reasons.some((reason) => /purchasedCredits/.test(reason)));

	const staleCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const stale = await staleCycle.start(async () => ({
		quota: quota(80, 70, new Date(Date.now() - 60 * 60_000).toISOString(), new Date(Date.now() + 86_400_000).toISOString(), true),
		gate: gate(),
	}));
	assert.equal(stale.ok, false);
	assert.ok(stale.reasons.some((reason) => /stale|age/.test(reason)));

	const resetCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const resetProbes = [
		{ quota: quota(80, 70, new Date().toISOString(), new Date(Date.now() + 10_000_000).toISOString()), gate: gate() },
		{ quota: quota(80, 70, new Date().toISOString(), new Date(Date.now() + 10_000_000).toISOString()), gate: gate() },
		{ quota: quota(85, 75, new Date().toISOString(), new Date(Date.now() + 20_000_000).toISOString()), gate: gate() },
	];
	let resetIndex = 0;
	const resetProbe = async () => resetProbes[Math.min(resetIndex++, resetProbes.length - 1)]!;
	await resetCycle.start(resetProbe);
	await resetCycle.beforeTurn(1, resetProbe);
	const resetAfter = await resetCycle.afterTurn(1, resetProbe);
	assert.equal(resetAfter.ok, false);
	assert.ok(resetAfter.reasons.some((reason) => /reset|increased/.test(reason)));

	const capCycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc", credentialFingerprintSha256: "f".repeat(64) });
	const capProbes = [
		{ quota: quota(80, 70), gate: gate() },
		{ quota: quota(80, 70), gate: gate() },
		{ quota: quota(78.5, 69.5), gate: gate() },
	];
	let capIndex = 0;
	const capProbe = async () => capProbes[Math.min(capIndex++, capProbes.length - 1)]!;
	await capCycle.start(capProbe);
	await capCycle.beforeTurn(1, capProbe);
	const capAfter = await capCycle.afterTurn(1, capProbe);
	assert.equal(capAfter.ok, false);
	assert.ok(capAfter.reasons.some((reason) => /cumulative/.test(reason)));
});

test("H07/H08 authority root is OS-account based, canonical registry fails closed, and expiry is revalidated in the consume lock", async () => {
	const original = {
		IDU_HOME: process.env.IDU_HOME,
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
	};
	const canonicalBefore = resolvePodaCanonicalAuthorizationRegistryPath();
	try {
		process.env.IDU_HOME = "C:\\tmp-idu-override";
		process.env.HOME = "C:\\tmp-home-override";
		process.env.USERPROFILE = "C:\\tmp-profile-override";
		const canonicalAfter = resolvePodaCanonicalAuthorizationRegistryPath();
		assert.equal(canonicalAfter, canonicalBefore);
		assert.match(canonicalAfter.replace(/\\/g, "/"), /\/\.idu\/poda\/live-authorization-registry\.json$/);
		assert.equal(canonicalAfter.includes("tmp-idu-override"), false);
		assert.equal(canonicalAfter.includes("tmp-profile-override"), false);
	} finally {
		if (original.IDU_HOME === undefined) delete process.env.IDU_HOME; else process.env.IDU_HOME = original.IDU_HOME;
		if (original.HOME === undefined) delete process.env.HOME; else process.env.HOME = original.HOME;
		if (original.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = original.USERPROFILE;
	}

	const { authorization } = makeSpecAndActivation();
	const tempDir = mkdtempSync(join(tmpdir(), "poda-h07-h08-"));
	const missingCanonical = join(tempDir, "missing", "registry.json");
	const missing = await consumePodaLiveAuthorization({
		authorization,
		registryPath: missingCanonical,
		requireExistingRegistry: true,
	});
	assert.equal(missing.consumed, false);
	assert.ok(missing.reasons.some((reason) => /missing; refusing to restart history/.test(reason)));
	assert.equal(existsSync(missingCanonical), false);
	assert.equal(inspectPodaAuthorizationRegistry(missingCanonical, { requireExisting: true }).ok, false);

	const corrupted = join(tempDir, "corrupted.json");
	writeFileSync(corrupted, "{not-json", "utf8");
	const corruptedResult = await consumePodaLiveAuthorization({ authorization, registryPath: corrupted });
	assert.equal(corruptedResult.consumed, false);
	assert.ok(corruptedResult.reasons.some((reason) => /corrupted/.test(reason)));

	const duplicateRegistry = join(tempDir, "duplicate.json");
	writeFileSync(
		duplicateRegistry,
		JSON.stringify({
			schemaVersion: 1,
			used: [
				{ authorizationId: "same", runId: "r1", specSha256: "a".repeat(64), usedAt: new Date().toISOString() },
				{ authorizationId: "same", runId: "r2", specSha256: "b".repeat(64), usedAt: new Date().toISOString() },
			],
		}),
		"utf8",
	);
	const duplicateResult = await consumePodaLiveAuthorization({ authorization, registryPath: duplicateRegistry });
	assert.equal(duplicateResult.consumed, false);
	assert.ok(duplicateResult.reasons.some((reason) => /duplicates an existing authorization identity/.test(reason)));

	// Expiry is rechecked inside the lock after contention: verification before lock would still be valid.
	const contentionRegistry = join(tempDir, "contention-registry.json");
	const expiringAuth = {
		...authorization,
		authorizationId: "auth-expiring-contention",
		runId: "run-expiring-contention",
		issuedAt: new Date(Date.now() - 1_000).toISOString(),
		expiresAt: new Date(Date.now() + 60).toISOString(),
	};
	const lockPath = `${contentionRegistry}.lock`;
	mkdirSync(lockPath, { recursive: true });
	const pending = consumePodaLiveAuthorization({ authorization: expiringAuth, registryPath: contentionRegistry });
	await new Promise((resolve) => setTimeout(resolve, 160));
	execFileSync(process.execPath, ["-e", "const fs=require('fs');fs.rmdirSync(process.argv[1])", lockPath]);
	const expired = await pending;
	assert.equal(expired.consumed, false);
	assert.ok(expired.reasons.some((reason) => /expired at consumption critical section/.test(reason)));
	assert.equal(existsSync(contentionRegistry), false);
});

test("H11 billing cycle reconciles every snapshot interval, separates attribution, and blocks at cap including exact equality", async () => {
	const limits = { max5hPp: 5, maxWeeklyPp: 2, reserve5hPct: 20, reserveWeeklyPct: 25, minMonthlyCreditsUsd: 5 };
	const weeklyReset = new Date(Date.now() + 4 * 86_400_000).toISOString();
	const shape = (remaining5h: number, remainingWeekly = 96.83) =>
		quota(remaining5h, remainingWeekly, new Date().toISOString(), weeklyReset, false, null);
	const cycle = createPodaLiveBillingCycle({ limits, accountLabel: "cc-h11", credentialFingerprintSha256: sha256("fake") });
	const probes = [
		{ quota: shape(100), gate: gate() },
		{ quota: shape(100), gate: gate() },
		{ quota: shape(96), gate: gate() },
		{ quota: shape(93), gate: gate() },
		{ quota: shape(92), gate: gate() },
		{ quota: shape(92), gate: gate() },
	];
	let index = 0;
	const probe = async () => probes[Math.min(index++, probes.length - 1)]!;
	const start = await cycle.start(probe);
	assert.equal(start.ok, true, start.reasons.join("; "));
	const before1 = await cycle.beforeTurn(1, probe);
	assert.equal(before1.ok, true, before1.reasons.join("; "));
	const after1 = await cycle.afterTurn(1, probe);
	assert.equal(after1.ok, true, after1.reasons.join("; "));
	assert.equal(after1.delta5hPp, 4);
	assert.equal(after1.observedAccount5hPp, 4);
	assert.equal(after1.missionAttributable5hPp, 4);
	assert.equal(after1.unattributedOrAmbiguous5hPp, 0);

	const before2 = await cycle.beforeTurn(2, probe);
	assert.equal(before2.ok, false);
	assert.ok(before2.reasons.some((reason) => /cumulative observed 5h consumption 7pp reached cap 5pp/.test(reason)));
	assert.ok(before2.reasons.some((reason) => /unattributed\/ambiguous/.test(reason)));
	assert.equal(before2.attribution.observedAccount5hPp, 7);
	assert.equal(before2.attribution.missionAttributable5hPp, 4);
	assert.equal(before2.attribution.unattributedOrAmbiguous5hPp, 3);
	assert.equal(before2.attribution.attributionStatus, "unattributed_or_ambiguous");

	const after2 = await cycle.afterTurn(2, probe);
	assert.equal(after2.ok, false);
	assert.equal(after2.observedAccount5hPp, 8);
	assert.equal(after2.missionAttributable5hPp, 5);
	assert.equal(after2.unattributedOrAmbiguous5hPp, 3);
	assert.ok(after2.reasons.some((reason) => /cumulative observed 5h consumption 8pp exceeds 5pp/.test(reason)));

	const final = await cycle.finalize(probe);
	assert.equal(final.ok, false);
	const evidence = cycle.evidence();
	assert.equal(evidence.ok, false);
	assert.equal(evidence.cumulative5hPp, 8);
	assert.equal(evidence.attribution.observedAccount5hPp, 8);
	assert.equal(evidence.attribution.missionAttributable5hPp, 5);
	assert.equal(evidence.attribution.unattributedOrAmbiguous5hPp, 3);
	assert.equal(evidence.attribution.attributionStatus, "unattributed_or_ambiguous");
	assert.equal(evidence.turns[0].cumulative5hPp, 4);
	assert.equal(evidence.turns[1].cumulative5hPp, 8);

	// Exact cap: the next pre-dispatch check must reject equality, not only > cap.
	const exactCap = createPodaLiveBillingCycle({ limits, accountLabel: "cc-h11-exact", credentialFingerprintSha256: sha256("fake") });
	const exactProbes = [
		{ quota: shape(100), gate: gate() },
		{ quota: shape(100), gate: gate() },
		{ quota: shape(95), gate: gate() },
		{ quota: shape(95), gate: gate() },
	];
	let exactIndex = 0;
	const exactProbe = async () => exactProbes[Math.min(exactIndex++, exactProbes.length - 1)]!;
	await exactCap.start(exactProbe);
	await exactCap.beforeTurn(1, exactProbe);
	const exactAfter = await exactCap.afterTurn(1, exactProbe);
	assert.equal(exactAfter.ok, true, exactAfter.reasons.join("; "));
	assert.equal(exactAfter.observedAccount5hPp, 5);
	const exactBefore2 = await exactCap.beforeTurn(2, exactProbe);
	assert.equal(exactBefore2.ok, false);
	assert.ok(exactBefore2.reasons.some((reason) => /cumulative observed 5h consumption 5pp reached cap 5pp/.test(reason)));

	// Post-last-turn consumption before finalize is counted and attributed separately.
	const finalGap = createPodaLiveBillingCycle({ limits, accountLabel: "cc-h11-final", credentialFingerprintSha256: sha256("fake") });
	const finalGapProbes = [
		{ quota: shape(100), gate: gate() },
		{ quota: shape(100), gate: gate() },
		{ quota: shape(98), gate: gate() },
		{ quota: shape(98), gate: gate() },
		{ quota: shape(97), gate: gate() },
		{ quota: shape(95), gate: gate() },
	];
	let finalIndex = 0;
	const finalProbe = async () => finalGapProbes[Math.min(finalIndex++, finalGapProbes.length - 1)]!;
	await finalGap.start(finalProbe);
	await finalGap.beforeTurn(1, finalProbe);
	await finalGap.afterTurn(1, finalProbe);
	await finalGap.beforeTurn(2, finalProbe);
	await finalGap.afterTurn(2, finalProbe);
	const finalGapResult = await finalGap.finalize(finalProbe);
	assert.equal(finalGapResult.ok, false);
	const finalGapEvidence = finalGap.evidence();
	assert.equal(finalGapEvidence.cumulative5hPp, 5);
	assert.equal(finalGapEvidence.attribution.missionAttributable5hPp, 3);
	assert.equal(finalGapEvidence.attribution.unattributedOrAmbiguous5hPp, 2);
});

test("B2 broker real mode delivers credential via stdin, keeps it out of inspect/env/args/files and separates worker/proxy networks", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip(version.out);
	const missionDir = mkdtempSync(join(tmpdir(), "poda-b2-broker-"));
	const secret = "FAKE_CC_BROKER_SECRET_9f3a7c";
	const activation = {
		schemaVersion: 1,
		authorizationSource: "approved_activation_artifact",
		runId: "run-b2",
		operatorId: "operator",
		authorizationReference: "ref",
		missionContractSha256: "a".repeat(64),
		approvedRevisionSha: "b".repeat(40),
		verifierArtifactSha256: "c".repeat(64),
		budgetSha256: "d".repeat(64),
		policySha256: "e".repeat(64),
		provider: {
			provider: "commandcode",
			endpoint: "https://api.commandcode.ai/provider/v1",
			modelAlias: "deepseek/deepseek-v4.1-flash",
		},
		egress: { allowedHost: "api.commandcode.ai", generalInternet: false },
		credential: { brokerOnly: true, workerAccess: false },
	} as never;
	const broker = await startPodaOperationalBroker({
		missionId: "real-b2-test",
		sessionId: "session-b2",
		executionId: "exec-b2",
		expectedModel: "poda-fake-chat",
		workerToken: "worker-token-b2",
		tokenExpiresAtEpochMs: Date.now() + 60_000,
		deadlineEpochMs: Date.now() + 60_000,
		budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
		requestLimits: { maxBytes: 1024, maxConcurrent: 1, maxRequests: 2 },
		script: [],
		upstreamMode: "real_provider",
		activation,
		providerCredential: secret,
		missionDir,
	});
	try {
		await broker.start();
		const inspect = await broker.inspect();
		const inspectText = JSON.stringify(inspect);
		assert.equal(inspectText.includes(secret), false);
		const config = (inspect?.Config ?? {}) as Record<string, unknown>;
		const env = Array.isArray(config.Env) ? (config.Env as string[]) : [];
		assert.equal(env.some((entry) => entry.includes("PODA_PROVIDER_CREDENTIAL")), false);
		assert.equal(env.some((entry) => entry.includes(secret)), false);
		const cmd = Array.isArray(config.Cmd) ? (config.Cmd as unknown[]).map(String) : [];
		assert.equal(cmd.some((arg) => arg.includes(secret)), false);
		assert.equal(inspectText.includes("PODA_PROVIDER_CREDENTIAL"), false);

		const networks = (inspect?.NetworkSettings as { Networks?: Record<string, unknown> } | undefined)?.Networks ?? {};
		assert.ok(Object.keys(networks).includes(broker.networkName));
		assert.ok(broker.proxyNetworkName && Object.keys(networks).includes(broker.proxyNetworkName));

		const proxyName = `poda-p07-5-egress-${broker.runId}`;
		const proxyInspectRaw = await runDocker(["inspect", proxyName]);
		assert.equal(proxyInspectRaw.code, 0);
		const proxyInspect = (JSON.parse(proxyInspectRaw.out) as Array<Record<string, unknown>>)[0]!;
		const proxyNetworks = (proxyInspect.NetworkSettings as { Networks?: Record<string, unknown> } | undefined)?.Networks ?? {};
		assert.ok(broker.proxyNetworkName && Object.keys(proxyNetworks).includes(broker.proxyNetworkName));
		assert.equal(Object.keys(proxyNetworks).includes(broker.networkName), false);

		const files = execFileSync("node", ["-e", "const fs=require('fs'),p=require('path');function w(d){let o=[];for(const e of fs.readdirSync(d,{withFileTypes:true})){const a=p.join(d,e.name);if(e.isDirectory())o=o.concat(w(a));else if(e.isFile())o.push(a)}return o}console.log(JSON.stringify(w(process.argv[1])))", missionDir], { encoding: "utf8" });
		for (const file of JSON.parse(files) as string[]) {
			assert.equal(readFileSync(file, "utf8").includes(secret), false, `secret leaked into ${file}`);
		}
	} finally {
		const cleanup = await broker.stop();
		assert.equal(cleanup.containerRemoved, true);
		assert.equal(cleanup.leftoversFound, false);
	}
});

test("B6 minimal LIVE acceptance requires nonce, native tools, observed usage, honest identity, billing and cleanup", () => {
	const nonce = "live-nonce-1234567890";
	const completedRecord = {
		status: "completed",
		chunksSent: 4,
		realProviderCalls: 1,
		providerAttempted: true,
		providerAttempts: 1,
		requestSent: true,
		responseHeadersReceived: true,
		usageObserved: true,
		usage: { observed: true, input: 200, cached: 0, output: 25, gross: 225, newTokens: 225 },
		observedIdentity: {
			provider: "commandcode",
			model: "deepseek/deepseek-v4.1-flash",
			sessionId: "session-1",
			executionId: "exec-1",
			responseId: "resp-1",
		},
	};
	const base = {
		status: "completed",
		turns: [{ ok: true, summary: "Created the requested output from the input nonce.", observedGrossTokens: 225 }],
		verification: {
			passed: true,
			changedFiles: ["live-minimal-output.txt"],
			workspaceManifest: { "live-minimal-output.txt": { sha256: "a".repeat(64), sizeBytes: 64 } },
			evaluatorPhase: {
				verdict: {
					passed: true,
					reasons: [],
					checks: { requiredFileContainsText: true, requiredFilesPresent: true },
					executedCandidateCode: false,
					candidateStdoutUsedForVerdict: false,
				},
			},
		},
		broker: {
			realProviderCalls: 1,
			requests: [completedRecord],
			cleanup: { containerRemoved: true, networkRemoved: true, leftoversFound: false },
		},
		containers: [{ containerRemoved: true, dockerTopAfterStopFailed: true }],
		cleanup: classifyPodaLiveCleanup({
			brokerStarted: true,
			brokerCleanup: { containerRemoved: true, networkRemoved: true, leftoversFound: false },
			workerContainers: [{ containerRemoved: true, dockerTopAfterStopFailed: true }],
			turnsDispatched: 1,
			isolationLeftoversFound: false,
		}),
		memory: {
			journalEvidence: ["read:input.txt:ok", "write:live-minimal-output.txt:ok"],
		},
		isolation: { leftoversFound: false },
		billing: {
			ok: true,
			turns: [{ ok: true }],
			baseline: { purchasedCredits: 0, belowThreshold: false, monthlyCredits: 30 },
			final: { ok: true, purchasedCredits: 0, belowThreshold: false },
		},
	};
	const evaluate = (result: unknown, nonceValue = nonce) =>
		evaluatePodaMinimalLiveAcceptance({
			result: result as never,
			nonce: nonceValue,
			expectedProvider: "commandcode",
			expectedModel: "deepseek/deepseek-v4.1-flash",
			requireBilling: true,
		});
	const valid = evaluate(base);
	assert.equal(valid.passed, true, valid.reasons.join("; "));
	assert.equal(valid.identityStatus, "observed");

	const missingIdentity = evaluate({
		...base,
		broker: {
			...base.broker,
			requests: [{ ...completedRecord, observedIdentity: { provider: null, model: null, sessionId: "s", executionId: "e" } }],
		},
	});
	assert.equal(missingIdentity.passed, true, missingIdentity.reasons.join("; "));
	assert.equal(missingIdentity.identityStatus, "unavailable");

	const mismatchedIdentity = evaluate({
		...base,
		broker: {
			...base.broker,
			requests: [{ ...completedRecord, observedIdentity: { ...completedRecord.observedIdentity, provider: "other-provider" } }],
		},
	});
	assert.equal(mismatchedIdentity.passed, false);
	assert.equal(mismatchedIdentity.identityStatus, "mismatch");

	const noUsage = evaluate({
		...base,
		broker: {
			...base.broker,
			requests: [{ ...completedRecord, usage: { observed: false } }],
		},
	});
	assert.equal(noUsage.passed, false);
	assert.ok(noUsage.reasons.some((reason) => /usage/.test(reason)));

	const noNativeRead = evaluate({ ...base, memory: { journalEvidence: ["write:live-minimal-output.txt:ok"] } });
	assert.equal(noNativeRead.passed, false);
	assert.ok(noNativeRead.reasons.some((reason) => /native read/.test(reason)));

	const noNonceCriterion = evaluate({
		...base,
		verification: {
			...base.verification,
			evaluatorPhase: {
				verdict: {
					...base.verification.evaluatorPhase.verdict,
					checks: { requiredFileContainsText: false, requiredFilesPresent: true },
				},
			},
		},
	});
	assert.equal(noNonceCriterion.passed, false);
	assert.ok(noNonceCriterion.reasons.some((reason) => /nonce criterion/.test(reason)));

	const shortNonce = evaluate(base, "short");
	assert.equal(shortNonce.passed, false);

	const noBilling = evaluate({ ...base, billing: null });
	assert.equal(noBilling.passed, false);
	assert.ok(noBilling.reasons.some((reason) => /billing/.test(reason)));

	const billingPurchased = evaluate({
		...base,
		billing: {
			...base.billing,
			baseline: { purchasedCredits: 1, belowThreshold: false, monthlyCredits: 30 },
		},
	});
	assert.equal(billingPurchased.passed, false);

	const noStream = evaluate({
		...base,
		broker: {
			...base.broker,
			requests: [{ ...completedRecord, chunksSent: 0 }],
		},
	});
	assert.equal(noStream.passed, false);
	assert.ok(noStream.reasons.some((reason) => /streaming/.test(reason)));

	const noCleanup = evaluate({ ...base, isolation: { leftoversFound: true } });
	assert.equal(noCleanup.passed, false);
	assert.ok(noCleanup.reasons.some((reason) => /cleanup/.test(reason)));

	const live001PreTurnCancelled = evaluate({
		...base,
		status: "cancelled",
		turns: [],
		verification: null,
		broker: {
			realProviderCalls: 0,
			requests: [],
			cleanup: { containerRemoved: true, networkRemoved: true, leftoversFound: false },
		},
		containers: [],
		cleanup: classifyPodaLiveCleanup({
			brokerStarted: true,
			brokerCleanup: { containerRemoved: true, networkRemoved: true, leftoversFound: false },
			workerContainers: [],
			turnsDispatched: 0,
			isolationLeftoversFound: false,
		}),
		memory: { journalEvidence: [] },
		billing: null,
	});
	assert.equal(live001PreTurnCancelled.checks.cleanup, true);
	assert.equal(live001PreTurnCancelled.reasons.some((reason) => /cleanup/.test(reason)), false);
	assert.equal(live001PreTurnCancelled.passed, false);

	const workerNotRemoved = evaluate({
		...base,
		cleanup: classifyPodaLiveCleanup({
			brokerStarted: true,
			brokerCleanup: { containerRemoved: true, networkRemoved: true, leftoversFound: false },
			workerContainers: [{ containerRemoved: false, dockerTopAfterStopFailed: false }],
			turnsDispatched: 1,
			isolationLeftoversFound: false,
		}),
	});
	assert.equal(workerNotRemoved.passed, false);
	assert.ok(workerNotRemoved.reasons.some((reason) => /cleanup/.test(reason)));
	assert.ok(workerNotRemoved.reasons.some((reason) => /worker=created_not_removed/.test(reason)));

	const emptySummary = evaluate({
		...base,
		turns: [{ ok: true, summary: "[simulated model responses through PODA broker]", observedGrossTokens: 225 }],
	});
	assert.equal(emptySummary.passed, false);
	assert.ok(emptySummary.reasons.some((reason) => /generative response/.test(reason)));

	const live002TransportFailure = evaluate({
		...base,
		status: "cancelled",
		turns: [
			{
				ok: false,
				summary: "[CommandCode via PODA broker] Pi exited unknown",
				observedGrossTokens: 0,
			},
		],
		verification: null,
		broker: {
			realProviderCalls: 0,
			requests: [
				{
					status: "failed",
					providerAttempted: true,
					providerAttempts: 1,
					requestSent: false,
					responseHeadersReceived: false,
					realProviderCalls: 0,
					usage: { observed: false, gross: 0, newTokens: 0 },
					settlement: "reservation_released_before_send",
				},
			],
			cleanup: { containerRemoved: true, networkRemoved: true, leftoversFound: false },
		},
		memory: { journalEvidence: [] },
		billing: {
			ok: true,
			turns: [{ ok: true }],
			baseline: { purchasedCredits: 0, belowThreshold: false, monthlyCredits: 30 },
			final: { ok: true, purchasedCredits: 0, belowThreshold: false },
		},
	});
	assert.equal(live002TransportFailure.passed, false);
	assert.equal(live002TransportFailure.checks.response_generative_observed, false);
	assert.equal(live002TransportFailure.checks.provider_attempt_recorded, true);
	assert.equal(live002TransportFailure.checks.provider_request_sent, false);
	assert.equal(live002TransportFailure.checks.provider_response_received, false);
	assert.equal(live002TransportFailure.checks.real_provider_call_observed, false);
	assert.equal(live002TransportFailure.checks.provider_usage_observed, false);
	assert.equal(live002TransportFailure.checks.cleanup, true);
});

test("LIVE 001 cleanup classification distinguishes not_created, removed, not_removed and unknown resources", () => {
	const brokerRemoved = {
		containerRemoved: true,
		networkRemoved: true,
		leftoversFound: false,
	};
	const live001Shape = classifyPodaLiveCleanup({
		brokerStarted: true,
		brokerCleanup: brokerRemoved,
		workerContainers: [],
		turnsDispatched: 0,
		isolationLeftoversFound: false,
	});
	assert.deepEqual(live001Shape, {
		broker: "created_and_removed",
		worker: "not_created",
		leftoversFound: false,
		effective: true,
	});

	const workerRemoved = classifyPodaLiveCleanup({
		brokerStarted: true,
		brokerCleanup: brokerRemoved,
		workerContainers: [{ containerRemoved: true, dockerTopAfterStopFailed: true }],
		turnsDispatched: 1,
		isolationLeftoversFound: false,
	});
	assert.equal(workerRemoved.worker, "created_and_removed");
	assert.equal(workerRemoved.effective, true);

	const workerNotRemoved = classifyPodaLiveCleanup({
		brokerStarted: true,
		brokerCleanup: brokerRemoved,
		workerContainers: [{ containerRemoved: false, dockerTopAfterStopFailed: false }],
		turnsDispatched: 1,
		isolationLeftoversFound: false,
	});
	assert.equal(workerNotRemoved.worker, "created_not_removed");
	assert.equal(workerNotRemoved.effective, false);
	assert.equal(workerNotRemoved.leftoversFound, true);

	const workerUnknown = classifyPodaLiveCleanup({
		brokerStarted: true,
		brokerCleanup: brokerRemoved,
		workerContainers: [],
		turnsDispatched: 1,
		isolationLeftoversFound: false,
	});
	assert.equal(workerUnknown.worker, "unknown");
	assert.equal(workerUnknown.effective, false);

	const brokerNotRemoved = classifyPodaLiveCleanup({
		brokerStarted: true,
		brokerCleanup: { containerRemoved: false, networkRemoved: true, leftoversFound: false },
		workerContainers: [],
		turnsDispatched: 0,
		isolationLeftoversFound: false,
	});
	assert.equal(brokerNotRemoved.broker, "created_not_removed");
	assert.equal(brokerNotRemoved.effective, false);

	const brokerUnknown = classifyPodaLiveCleanup({
		brokerStarted: true,
		brokerCleanup: null,
		workerContainers: [],
		turnsDispatched: 0,
		isolationLeftoversFound: false,
	});
	assert.equal(brokerUnknown.broker, "unknown");
	assert.equal(brokerUnknown.effective, false);

	const neitherCreated = classifyPodaLiveCleanup({
		brokerStarted: false,
		brokerCleanup: null,
		workerContainers: [],
		turnsDispatched: 0,
		isolationLeftoversFound: false,
	});
	assert.equal(neitherCreated.broker, "not_created");
	assert.equal(neitherCreated.worker, "not_created");
	assert.equal(neitherCreated.effective, true);

	const unknownDockerTop = classifyPodaLiveCleanup({
		brokerStarted: true,
		brokerCleanup: brokerRemoved,
		workerContainers: [{ containerRemoved: true, dockerTopAfterStopFailed: false }],
		turnsDispatched: 1,
		isolationLeftoversFound: false,
	});
	assert.equal(unknownDockerTop.worker, "unknown");
	assert.equal(unknownDockerTop.effective, false);
});

test("H13 Pi retries are explicitly disabled and effective configuration is verified through Pi SettingsManager", async (t) => {
	// Pi's own SettingsManager is read from the installed package: npm's global folder, wherever this machine keeps it.
	const npmRoot = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], { encoding: "utf8", shell: process.platform === "win32", timeout: 30_000 });
	const piPackageDir = join((npmRoot.stdout ?? "").trim(), "@earendil-works", "pi-coding-agent").replace(/\\/g, "/");
	if (npmRoot.status !== 0 || !existsSync(join(piPackageDir, "package.json"))) {
		// Skipped only where Pi itself is absent; an installed Pi whose package cannot be found here fails.
		const resolved = unwrapCmdExecutable("pi", ["--version"]);
		const pi = spawnSync(resolved.command, resolved.args, { encoding: "utf8", timeout: 20_000, shell: false });
		assert.equal((pi.error as NodeJS.ErrnoException | undefined)?.code, "ENOENT", `Pi is installed but its package was not found at ${piPackageDir}`);
		return t.skip("Pi not installed");
	}
	const root = mkdtempSync(join(tmpdir(), "poda-h13-retry-"));
	const executor = new PodaDockerPiExecutor({
		missionId: "poda-h13-retry-unit",
		workspacePath: join(root, "workspace"),
		missionDir: join(root, "mission"),
		brokerBaseUrl: "http://broker:8787/provider/v1",
		brokerNetwork: "poda-h13-retry-net",
		workerToken: "f".repeat(32),
		modelAlias: "poda-fake-chat",
		tools: ["read", "write", "edit"],
		piPackageDir,
		expectedPiVersion: "1.10.0",
		maxWallClockMs: 10_000,
	});
	const settingsPath = join(root, "mission", "pi-agent", "settings.json");
	const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		retry?: { enabled?: boolean; maxRetries?: number; provider?: { maxRetries?: number } };
	};
	assert.equal(settings.retry?.enabled, false);
	assert.equal(settings.retry?.maxRetries, 0);
	assert.equal(settings.retry?.provider?.maxRetries, 0);
	void executor;
	// The check every turn runs before Pi starts, on the settings the executor wrote.
	const effective = await verifyPodaPiRetryDisabled({
		piPackageDir,
		workspacePath: join(root, "workspace"),
		agentDir: join(root, "mission", "pi-agent"),
	});
	assert.equal(effective.enabled, false);
	assert.equal(effective.maxRetries, 0);
	assert.equal(effective.providerMaxRetries, 0);
	assert.match(effective.source, /SettingsManager/);
});

test("Phase A output token ceiling is mission-scoped, validated and bound into authorization identity", () => {
	assert.equal(PODA_DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST, 512);
	assert.equal(PODA_MINIMAL_MAX_OUTPUT_TOKENS_PER_REQUEST, 512);
	assert.equal(PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST, 8192);
	assert.equal(resolvePodaMaxOutputTokensPerRequest(), 512);
	assert.equal(resolvePodaMaxOutputTokensPerRequest(8192), 8192);
	assert.throws(() => resolvePodaMaxOutputTokensPerRequest(0), /positive integer/);
	assert.throws(() => resolvePodaMaxOutputTokensPerRequest(1.5), /positive integer/);
	assert.throws(() => resolvePodaMaxOutputTokensPerRequest(128001), /positive integer/);
	const { spec, activation, rawSha } = makeSpecAndActivation();
	assert.equal(spec.executor.maxOutputTokensPerRequest, 512);
	const base = computePodaSpecBindings({ spec, activation, rawSpecSha256: rawSha });
	const observerLimitSpec = {
		...spec,
		executor: { ...spec.executor, maxOutputTokensPerRequest: 8192 },
	};
	const changed = computePodaSpecBindings({
		spec: observerLimitSpec,
		activation,
		rawSpecSha256: rawSha,
	});
	assert.notEqual(base.executorIdentitySha256, changed.executorIdentitySha256);
	const reasoningLowSpec = {
		...spec,
		executor: {
			...spec.executor,
			reasoning: buildPodaCommandCodeReasoningProfile({
				effort: "low",
				model: spec.executor.model,
			}),
		},
	};
	const reasoningChanged = computePodaSpecBindings({
		spec: reasoningLowSpec,
		activation,
		rawSpecSha256: rawSha,
	});
	assert.notEqual(base.executorIdentitySha256, reasoningChanged.executorIdentitySha256);
});
