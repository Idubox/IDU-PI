import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "../src/lab.js";
import {
	buildP07HardenedDockerCreateArgs,
	buildP07IsolationObservationFromProbe,
	evaluateP07DockerIsolationProbe,
	resolveP07ImmutableLocalImage,
	runP07DockerIsolationProbe,
} from "../src/poda/p07-docker-isolation.js";
import {
	buildPellizcoIsolationEvidenceFromVerifierProbe,
	evaluateP07IsolatedVerifierProbe,
	runP07IsolatedVerifierProbe,
} from "../src/poda/p07-isolated-verifier.js";
import {
	P07_INFERENCE_SPLIT_EVALUATION,
	runP07FakeInferenceTransportDemo,
} from "../src/poda/p07-inference-split.js";
import {
	evaluateP07DockerTransportProbe,
	runP07DockerFakeTransportProbe,
} from "../src/poda/p07-docker-transport-probe.js";
import {
	PODA_MEMORY_PRINCIPLES,
	buildPodaMemoryLayout,
	buildPodaMemoryPartitionPlan,
	evaluatePodaMemoryIsolation,
	parsePodaWorkerMemoryProposals,
	validatePodaMemoryRecord,
} from "../src/poda/poda-memory-policy.js";
import {
	loadPodaProtectedAnchorFromRevision,
	validatePodaProtectedAnchorDescriptor,
} from "../src/poda/poda-protected-anchor.js";
import {
	createPellizcoOfflineFixture,
	evaluatePellizcoIndependentVerdict,
	verifyPellizcoConstitutionIntegrity,
} from "../src/poda/pellizco.js";
import {
	buildSupervisedExperienceCorpus,
	generateSupervisedProposals,
} from "../src/poda/supervised-learning.js";
import type { ExperienceRecord } from "../src/routing-advisor.js";
import {
	preparePodaV01MissionDispatch,
	inspectPodaV01Readiness,
	PODA_V01_UI_DECISIONS,
} from "../src/poda/p07-v01-transition.js";
import type { PodaMissionContract } from "../src/poda/poda-mission-contract.js";
import {
	P07_A_POLICY,
	P07_MODEL_REVISION_OBSERVATION,
	P07_SERVICE_WINDOW_PROVENANCE,
} from "../src/poda/p07-policy.js";
import { evaluateP07EffectiveIsolation } from "../src/poda/p07-isolation.js";
import { podaDockerProbe } from "./poda-docker-probe.js";

function tmp(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("P07.4 Docker isolation helper: hardened create flags, local immutable image identity, and evaluator fail-closed", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	let image;
	try {
		image = await resolveP07ImmutableLocalImage("node:24");
	} catch {
		return t.skip("local node:24 image unavailable (no pulls authorized)");
	}
	assert.equal(image.identityVerified, true);
	assert.match(image.imageId, /^sha256:[0-9a-f]{64}$/);
	assert.match(image.immutableRef, /@sha256:[0-9a-f]{64}$/);
	const args = buildP07HardenedDockerCreateArgs({
		name: "test",
		runId: "test",
		imageRef: image.immutableRef,
		mounts: [{ source: "/tmp/ws", target: "/workspace", readOnly: false }],
		command: ["node", "-e", "console.log(1)"],
	});
	assert.ok(args.includes("--pull=never"));
	assert.ok(args.includes("--read-only"));
	assert.ok(args.includes("--network"));
	assert.equal(args[args.indexOf("--network") + 1], "none");
	assert.ok(args.includes("--cap-drop"));
	assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
	assert.ok(args.join(" ").includes("no-new-privileges"));
	assert.ok(args.join(" ").includes("pids-limit 64"));
	assert.ok(args.join(" ").includes("memory 256m"));
	assert.ok(args.join(" ").includes("cpus 1"));
	assert.ok(!args.join(" ").includes("docker.sock"));
	assert.ok(!args.join(" ").includes("--privileged"));
	await assert.rejects(() => resolveP07ImmutableLocalImage("nonexistent-local-image:never"), /not found/);
});

test("P07.4 real Docker isolation probe: identity/config, positive controls, negative canaries, network/socket/process limits, termination and cleanup", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	let evidence;
	try {
		evidence = await runP07DockerIsolationProbe({ rootDir: tmpdir() });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (/not found|Docker no est|image.*not found/i.test(msg)) return t.skip(msg);
		throw err;
	}
	const evaluation = evaluateP07DockerIsolationProbe(evidence);
	assert.equal(evaluation.passed, true, evaluation.reasons.join("; "));
	assert.equal(evidence.image.identityVerified, true);
	assert.equal(evidence.effectiveConfig?.networkMode, "none");
	assert.equal(evidence.effectiveConfig?.readonlyRootfs, true);
	assert.equal(evidence.effectiveConfig?.capDropAll, true);
	assert.equal(evidence.effectiveConfig?.noNewPrivileges, true);
	assert.equal(evidence.effectiveConfig?.configUser, "1000:1000");
	assert.equal(evidence.effectiveConfig?.pidsLimit, 64);
	assert.equal(evidence.effectiveConfig?.memoryBytes, 256 * 1024 * 1024);
	assert.equal(evidence.effectiveConfig?.nanoCpus, 1_000_000_000);
	assert.equal(evidence.effectiveConfig?.seccompBuiltinEnabled, true);
	assert.equal(evidence.effectiveConfig?.dockerSocketMounted, false);
	assert.equal(evidence.effectiveConfig?.hostHomeMounted, false);
	const p = evidence.workerProbe as Record<string, any>;
	assert.equal(p.uid, 1000);
	assert.equal(p.gid, 1000);
	assert.equal(p.workspaceRead.ok, true);
	assert.equal(p.workspaceWrite.ok, true);
	assert.equal(p.armAMemoryRead.text, "FAKE_ARM_A_MEMORY_CANARY");
	assert.equal(p.rootWrite.ok, false);
	assert.equal(p.homeWrite.ok, false);
	assert.equal(p.tmpWrite.ok, true);
	assert.equal(p.statusFields.NoNewPrivs, "1");
	assert.equal(p.statusFields.Seccomp, "2");
	assert.match(p.statusFields.CapEff, /^0+$/);
	assert.equal(p.negative.oracleRoot.ok, false);
	assert.equal(p.negative.otherArmMemory.ok, false);
	assert.equal(p.negative.generalMemory.ok, false);
	assert.equal(p.negative.auditorMemory.ok, false);
	assert.equal(p.negative.hostAuth.ok, false);
	assert.equal(p.network.loopbackSelfConnect, true);
	assert.equal(p.network.cloudflare443, false);
	assert.equal(p.network.googleDns53, false);
	assert.equal(p.network.dockerHost445, false);
	assert.equal(p.dockerSocket.varRunExists, false);
	assert.equal(p.proc.hostPidExists, false);
	assert.equal(p.childProcess.spawned, true);
	assert.equal(p.childProcess.killed, true);
	const control = evidence.positiveControl as Record<string, any>;
	assert.equal(control.oracle.text, "FAKE_ORACLE_CANARY_NOT_REAL");
	assert.equal(control.otherArmMemory.text, "FAKE_OTHER_ARM_MEMORY_CANARY");
	assert.equal(control.generalMemory.text, "FAKE_GENERAL_MEMORY_CANARY");
	assert.equal(control.fakeCredential.ok, true);
	assert.equal(control.workspaceAllowed.text, "WORKSPACE_ALLOWED_CANARY");
	assert.equal(evidence.hostCanaries.fakeHostEnvSecretLeakedIntoWorker, false);
	assert.equal(evidence.terminationProbe.containerStoppedAfterKill, true);
	assert.equal(evidence.terminationProbe.dockerTopAfterStopFailed, true);
	assert.equal(evidence.terminationProbe.containerRemoved, true);
	assert.equal(evidence.cleanup.leftoversFound, false);

	const observation = buildP07IsolationObservationFromProbe(evidence);
	assert.equal(evaluateP07EffectiveIsolation(observation).effective, true);
});

test("P07.4 real isolated El Pellizco verifier: read-only mounts, no network/socket, valid pass, tampered cases rejected, cleanup", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	let evidence;
	try {
		evidence = await runP07IsolatedVerifierProbe({ rootDir: tmpdir() });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (/not found|Docker no est|image.*not found/i.test(msg)) return t.skip(msg);
		throw err;
	}
	const evaluation = evaluateP07IsolatedVerifierProbe(evidence);
	assert.equal(evaluation.passed, true, evaluation.reasons.join("; "));
	const byCase = Object.fromEntries(evidence.cases.map((c) => [c.caseId, c]));
	assert.equal(byCase.valid.actualPassed, true);
	assert.equal(byCase.tampered_submission.actualPassed, false);
	assert.equal(byCase.oracle_hash_mismatch.actualPassed, false);
	for (const c of evidence.cases) {
		const probe = c.probe as Record<string, unknown>;
		assert.equal(probe.uid, 1000);
		assert.equal(probe.protectedReadable, false);
		assert.equal(probe.oracleReadable, false);
		assert.equal(probe.rootWritable, false);
		assert.equal(probe.networkReachable, false);
		assert.equal(probe.dockerSocketAccessible, false);
		assert.equal(probe.noNewPrivs, "1");
		assert.equal(probe.seccomp, "2");
	}
	assert.equal(evidence.twoPhase.executorPhaseHadNoOracleMount, true);
	assert.equal(evidence.twoPhase.evaluatorDidNotExecuteCandidateCode, true);
	assert.equal(evidence.twoPhase.candidateStdoutExcludedFromVerdict, true);
	assert.equal(evidence.twoPhase.protectedPathsReadOnly, true);
	assert.equal(evidence.effectiveConfig?.readonlyRootfs, true);
	assert.equal(evidence.effectiveConfig?.networkMode, "none");
	assert.equal(evidence.effectiveConfig?.dockerSocketMounted, false);
	assert.equal(evidence.effectiveConfig?.hostSecretLeaked, false);
	for (const m of evidence.effectiveConfig?.mounts ?? []) {
		if (m.destination === "/verifier") assert.equal(m.readOnly, true, m.destination);
		if (m.destination === "/workspace") assert.equal(m.readOnly, false, m.destination);
	}
	assert.equal(evidence.containerRemoved, true);
	assert.equal(evidence.leftoversFound, false);

	const iso = buildPellizcoIsolationEvidenceFromVerifierProbe(evidence);
	assert.equal(iso.runtime, "docker");
	assert.equal(iso.readonlyRootFilesystem, true);
	assert.equal(iso.networkDisabled, true);
	assert.equal(iso.negativeProbePassed, true);
	assert.equal(iso.executorPhaseHadNoOracleMount, true);
	assert.equal(iso.evaluatorDidNotExecuteCandidateCode, true);
	assert.equal(iso.candidateStdoutExcludedFromVerdict, true);
	const fixture = createPellizcoOfflineFixture();
	const verdict = evaluatePellizcoIndependentVerdict({
		constitution: fixture.constitution,
		observation: {
			...fixture.observation,
			verifierExecution: { ...fixture.observation.verifierExecution, isolation: iso },
		},
	});
	assert.equal(verdict.status, "independent_verdict_pass", verdict.reasons.join("; "));
	const rejected = evaluatePellizcoIndependentVerdict({
		constitution: fixture.constitution,
		observation: {
			...fixture.observation,
			verifierExecution: {
				...fixture.observation.verifierExecution,
				isolation: { ...iso, readonlyRootFilesystem: false, networkDisabled: false },
			},
		},
	});
	assert.equal(rejected.status, "rejected");
});

test("P07.4 offline fictitious inference transport: identity binding, streaming, accounting, cancellation, cache continuity, no credential leak", async () => {
	const ev = await runP07FakeInferenceTransportDemo();
	assert.equal(ev.offlineFictitiousOnly, true);
	assert.equal(ev.realProviderCalls, 0);
	assert.equal(ev.wrongCapabilityTokenRejected, true);
	assert.equal(ev.wrongModelRejected, true);
	assert.equal(ev.coldRequest.statusCode, 200);
	assert.equal(ev.coldRequest.completed, true);
	assert.deepEqual(ev.coldRequest.chunks, ["fake ", "streamed ", "answer"]);
	assert.equal(ev.coldRequest.identityEcho?.provider, "commandcode");
	assert.equal(ev.coldRequest.identityEcho?.model, "deepseek/deepseek-v4.1-flash");
	assert.equal(ev.coldRequest.usage?.inputTokens, 18);
	assert.equal(ev.coldRequest.usage?.cachedInputTokens, 0);
	assert.equal(ev.coldRequest.usage?.outputTokens, 3);
	assert.equal(ev.coldRequest.usage?.totalTokens, 21);
	assert.equal(ev.warmRequest.completed, true);
	assert.ok((ev.warmRequest.usage?.cachedInputTokens ?? 0) > 0);
	assert.equal(ev.sessionCacheContinuityObserved, true);
	assert.equal(ev.cancelledRequest.cancelled, true);
	assert.equal(ev.cancelledRequest.abortRequested, true);
	assert.ok(ev.cancelledRequest.chunks.length >= 1);
	assert.equal(ev.cancellationAccounted, true);
	assert.equal(ev.providerCredentialUsedByBrokerOnly, true);
	assert.equal(ev.workerCapabilityTokenSeenInBrokerOutput, false);
	assert.equal(ev.brokerSecretAppearsInAnyWorkerResult, false);
	assert.equal(ev.accounting.some((a) => a.status === "rejected" && /capability token/.test(a.rejectionReason ?? "")), true);
	assert.equal(ev.accounting.filter((a) => a.status === "completed").length, 2);
	assert.equal(ev.accounting.filter((a) => a.status === "cancelled").length, 1);
	assert.match(P07_INFERENCE_SPLIT_EVALUATION.selectedMechanism, /inference_broker/);
	assert.ok(P07_INFERENCE_SPLIT_EVALUATION.reusedLabComponents.some((x) => x.includes("lab.ts")));
	assert.ok(P07_INFERENCE_SPLIT_EVALUATION.limitationsAndBlockers.some((x) => x.includes("not validation of real Pi")));
});

test("P07.4 real Docker two-container fictitious transport: internal network, broker-only secret, streaming/accounting/cancel/cache, no worker internet", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	let ev;
	try {
		ev = await runP07DockerFakeTransportProbe({ rootDir: tmpdir() });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (/not found|Docker no est|image.*not found/i.test(msg)) return t.skip(msg);
		throw err;
	}
	const evaluation = evaluateP07DockerTransportProbe(ev);
	assert.equal(evaluation.passed, true, evaluation.reasons.join("; "));
	assert.equal(ev.offlineFictitiousOnly, true);
	assert.equal(ev.realProviderCalls, 0);
	assert.equal(ev.brokerContainerConfig?.brokerSecretInBrokerEnv, true);
	assert.equal(ev.workerContainerConfig?.brokerSecretInWorkerEnv, false);
	assert.equal(ev.workerContainerConfig?.workerTokenInWorkerEnv, true);
	assert.equal(ev.brokerContainerConfig?.readonlyRootfs, true);
	assert.equal(ev.workerContainerConfig?.capDropAll, true);
	assert.equal(ev.workerContainerConfig?.noNewPrivileges, true);
	assert.equal(ev.brokerContainerConfig?.dockerSocketMounted, false);
	assert.equal(ev.workerContainerConfig?.dockerSocketMounted, false);
	assert.equal(ev.networkIsolation?.workerReachedBroker, true);
	assert.equal(ev.networkIsolation?.workerReachedExternalCloudflare, false);
	assert.equal(ev.networkIsolation?.workerReachedExternalGoogleDns, false);
	assert.equal(ev.networkIsolation?.workerReachedDockerHost, false);
	const out = ev.workerOutcome as Record<string, any>;
	assert.equal(out.wrongToken.statusCode, 401);
	assert.equal(out.wrongModel.statusCode, 403);
	assert.equal(out.cold.completed, true);
	assert.equal(out.cold.chunks.length, 3);
	assert.equal(out.cold.identityEcho.provider, "commandcode");
	assert.equal(out.warm.usage.cachedInputTokens, 9);
	assert.equal(out.cancelled.cancelled, true);
	assert.equal(out.brokerSecretPresentInEnv, false);
	assert.equal(ev.brokerAccounting.filter((a) => a.status === "completed").length, 2);
	assert.equal(ev.brokerAccounting.filter((a) => a.status === "cancelled").length, 1);
	assert.equal(ev.brokerAccounting.some((a) => a.cacheContinuity === "warm_resume"), true);
	assert.equal(ev.cleanup.containerRemoved, true);
	assert.equal(ev.cleanup.leftoversFound, false);
});

test("P07.4 memory policy: existing Engram reuse, controller writes, worker proposals, physical arm isolation and class validation", () => {
	const layoutA = buildPodaMemoryLayout({ stateRootDir: "/tmp/state", missionId: "m1", armId: "arm-a" });
	const layoutB = buildPodaMemoryLayout({ stateRootDir: "/tmp/state", missionId: "m1", armId: "arm-b" });
	const armA = layoutA.scopes.find((s) => s.name === "experimental_arm")!;
	const armB = layoutB.scopes.find((s) => s.name === "experimental_arm")!;
	assert.notEqual(armA.path, armB.path);
	assert.equal(armA.physicallyIsolatedPerArm, true);
	const plan = buildPodaMemoryPartitionPlan();
	assert.equal(plan.usesExistingEngramIntegration, true);
	assert.equal(plan.createsNewMemoryEngine, false);
	assert.equal(plan.requiresGentleAi, false);
	assert.equal(plan.controllerOwnsAuthorizedWrites, true);
	assert.ok(plan.workerEngramReadOnlyTools.includes("mem_search"));
	assert.ok(plan.workerEngramWriteToolsBlocked.includes("mem_save"));
	assert.match(plan.workerDirective, /READ-ONLY/);
	assert.deepEqual(plan.scopeAccess.mission_worker.write, []);
	assert.deepEqual(plan.scopeAccess.experimental_worker.write, []);
	assert.deepEqual(plan.scopeAccess.controller.write.includes("project_general"), true);
	assert.deepEqual(plan.scopeAccess.controller.write.includes("auditor_protected"), false);
	assert.deepEqual(plan.scopeAccess.auditor.write, ["auditor_protected"]);
	assert.equal(PODA_MEMORY_PRINCIPLES.controllerManagesAuthorizedWrites, true);

	const candidateText =
		'{"memory_candidates":[{"title":"Observation","type":"discovery","content":"Worker saw X but it is unverified."}]}';
	const parsed = parsePodaWorkerMemoryProposals({
		text: candidateText,
		missionId: "m1",
		armId: "arm-a",
	});
	assert.equal(parsed.proposals.length, 1);
	assert.equal(parsed.proposals[0].class, "worker_proposal");
	assert.equal(parsed.proposals[0].verificationStatus, "proposal");
	assert.equal(parsed.proposals[0].armId, "arm-a");
	assert.equal(parsed.rejected.length, 0);
	const badVerifiedProposal = validatePodaMemoryRecord({
		record: {
			...parsed.proposals[0],
			verificationStatus: "verified",
			verificationRef: "fake",
		},
		expectedArmId: "arm-a",
	});
	assert.equal(badVerifiedProposal.valid, false);
	const wrongArm = validatePodaMemoryRecord({
		record: parsed.proposals[0],
		expectedArmId: "arm-b",
	});
	assert.equal(wrongArm.valid, false);
	const controllerFact = validatePodaMemoryRecord({
		record: {
			recordId: "fact-1",
			scope: "mission",
			class: "verified_fact",
			missionId: "m1",
			armId: null,
			recordedByRole: "controller",
			verificationStatus: "verified",
			verificationRef: "verify:123",
			content: "Verified fact",
		},
	});
	assert.equal(controllerFact.valid, true);
	const workerFact = validatePodaMemoryRecord({
		record: {
			recordId: "fact-2",
			scope: "mission",
			class: "verified_fact",
			missionId: "m1",
			armId: null,
			recordedByRole: "experimental_worker",
			verificationStatus: "verified",
			verificationRef: "self",
			content: "Self verified",
		},
	});
	assert.equal(workerFact.valid, false);

	const clean = evaluatePodaMemoryIsolation({
		role: "experimental_worker",
		armId: "arm-a",
		mountedScopes: ["experimental_arm", "mission"],
		accessiblePaths: [],
		requestedReadPaths: ["/host-memory/other-arm.txt", "/memory/general.txt"],
		crossArmCanaryReadable: false,
		generalProjectMemoryReadable: false,
		hostEngramStoreReadable: false,
	});
	assert.equal(clean.passed, true, clean.reasons.join("; "));
	const leaked = evaluatePodaMemoryIsolation({
		role: "experimental_worker",
		armId: "arm-a",
		mountedScopes: ["experimental_arm", "project_general", "auditor_protected"],
		accessiblePaths: [],
		requestedReadPaths: [],
		crossArmCanaryReadable: true,
		generalProjectMemoryReadable: true,
		hostEngramStoreReadable: true,
	});
	assert.equal(leaked.passed, false);
	assert.ok(leaked.reasons.some((r) => /must not mount/.test(r)));
	assert.ok(leaked.reasons.some((r) => /cross-arm/.test(r)));
	assert.ok(leaked.reasons.some((r) => /host Engram/.test(r)));
});

test("P07.4 protected anchors load from an approved git revision, not mutable same-branch constants", () => {
	const root = tmp("p07-4-git-anchor-");
	try {
		const runGit = (...args: string[]) =>
			execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim();
		runGit("init", "-q");
		runGit("config", "user.email", "test@example.invalid");
		runGit("config", "user.name", "test");
		const anchorPath = "anchors/approved.json";
		mkdirSync(join(root, "anchors"), { recursive: true });
		const approvedContent = JSON.stringify({ anchorVersion: 1, approved: true });
		writeFileSync(join(root, anchorPath), approvedContent, "utf8");
		runGit("add", "-A");
		runGit("commit", "-q", "-m", "approved anchors");
		const approvedSha = runGit("rev-parse", "HEAD");
		const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
		const descriptor = {
			artifactPath: anchorPath,
			approvedRevisionRef: "poda-approved-controls/v1",
			approvedRevisionSha: approvedSha,
			anchorArtifactSha256: sha256(approvedContent),
		};
		assert.equal(validatePodaProtectedAnchorDescriptor(descriptor).valid, true);
		const loaded = loadPodaProtectedAnchorFromRevision({ repoRoot: root, descriptor });
		assert.equal(loaded.loaded, true, loaded.reasons.join("; "));
		assert.equal(loaded.source, "approved_protected_revision");
		assert.equal(loaded.artifactSha256, descriptor.anchorArtifactSha256);
		// Mutating the working branch must not change the approved revision anchor.
		writeFileSync(join(root, anchorPath), JSON.stringify({ anchorVersion: 1, approved: false }), "utf8");
		const stillApproved = loadPodaProtectedAnchorFromRevision({ repoRoot: root, descriptor });
		assert.equal(stillApproved.loaded, true);
		assert.equal(stillApproved.artifactSha256, descriptor.anchorArtifactSha256);
		const tamperedHostSha = loadPodaProtectedAnchorFromRevision({
			repoRoot: root,
			descriptor: { ...descriptor, anchorArtifactSha256: "f".repeat(64) },
		});
		assert.equal(tamperedHostSha.loaded, false);
		assert.match(tamperedHostSha.reasons.join("; "), /sha256 mismatch/);
		const mainRef = validatePodaProtectedAnchorDescriptor({
			...descriptor,
			approvedRevisionRef: "main",
		});
		assert.equal(mainRef.valid, false);
		assert.ok(mainRef.reasons.some((r) => /mutable branch/.test(r)));
		const traversal = validatePodaProtectedAnchorDescriptor({
			...descriptor,
			artifactPath: "../outside.json",
		});
		assert.equal(traversal.valid, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07.4 service_window_unpinned provenance is applied in corpus normalization and excluded from learning/proposals", () => {
	const baseConfig = {
		routeClass: "R1_SINGLE_EXECUTOR" as const,
		mechanism: "new_stock_session" as const,
		harness: "pi",
		cliVersion: "1.10.0",
		model: "deepseek/deepseek-v4.1-flash",
		modelRevision: null,
		billingKind: "subscription" as const,
		effectiveProvider: "commandcode",
		effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
		effectiveAccount: "cc-test",
		capsuleIsolation: "stock_with_residuals" as const,
		configHash: "cfg",
		policyVersion: "p07a-policy/v2",
		sessionState: "fresh" as const,
	};
	const base = (id: string, provenance: ExperienceRecord["provenance"]): ExperienceRecord => ({
		experienceId: id,
		schemaVersion: 1,
		recordedAt: "2026-12-14T23:00:00.000Z",
		provenance,
		sourceKind: "observed_production",
		task: {
			taskId: id,
			taskClass: "small_edit",
			dataClass: "D0",
			divisible: false,
			requiresWrite: true,
			taskFamily: id,
		},
		configuration: baseConfig,
		capabilities: {
			enabledMcps: [],
			usedMcps: [],
			enabledSkills: [],
			usedSkills: [],
			enabledInstructions: [],
			usedInstructions: [],
			optionalAuditorsEnabled: [],
			optionalAuditorsUsed: [],
			enabledClassifiers: [],
			usedClassifiers: [],
			mandatoryControls: [],
		},
		consumption: {
			meteredCostUsd: null,
			additionalMonetarySpendUsd: 0,
			apiEquivalentUsd: 0,
			quotaDeltaByAccount: {},
			quotaAttribution: "not_applicable",
			latencyMs: 100,
			timeToFirstObservableEventMs: 10,
			tokens: {
				inputTokens: 100,
				outputTokens: 20,
				reasoningTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				grossTokens: 120,
				newTokens: 120,
				cacheReuseRatio: 0,
				semantics: "pi_additive",
				reasoningAccountingMode: "inclusive_in_output",
				exactGrossTokens: 120,
				exactNewTokens: 120,
			},
			overhead: {
				startupMs: 0,
				startupUsdEq: null,
				sessionSwitchUsdEq: null,
				cacheLossUsdEq: null,
				toolSurfaceUsdEq: null,
				classificationUsdEq: null,
				auditAndReviewUsdEq: null,
				expectedReworkUsdEq: null,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		outcome: {
			verifiedPass: true,
			visiblePass: true,
			hiddenPass: true,
			defectsCount: 0,
			reworkAttempts: 0,
			delegationsCompleted: 0,
			blockedAttempts: 0,
			failureClass: null,
			verificationExecuted: true,
			processTermination: "completed",
			missionCompleted: true,
			interruptionCause: null,
		},
		evidence: {
			runId: id,
			experimentRunId: "exp-run",
			commitRef: "c837175",
			verifierRef: "p07-independent-deterministic-verifier",
			diffLinesAdded: 1,
			diffLinesRemoved: 0,
			evidenceRefs: ["fixture"],
			limitations: [],
		},
	});
	const svc = base("svc-1", P07_SERVICE_WINDOW_PROVENANCE);
	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [svc],
	});
	assert.equal(corpus.countsByBucket.service_window_descriptive_only, 1);
	assert.equal(corpus.countsByProvenance.service_window_unpinned, 1);
	const entry = corpus.normalizedEntries.find((e) => e.record.experienceId === "svc-1")!;
	assert.equal(entry.bucket, "service_window_descriptive_only");
	assert.equal(entry.provenance, "service_window_unpinned");
	assert.equal(entry.causalEligible, false);
	assert.equal(entry.eligibilityDimensions.qualityEligible, false);
	assert.equal(entry.eligibilityDimensions.consumptionEligible, false);
	assert.equal(entry.eligibilityDimensions.availabilityEligible, false);
	assert.ok(entry.exclusionReasons.some((r) => /service_window_unpinned/.test(r)));
	assert.ok(corpus.inventory.quarantinedEntries.some((q) => q.experienceId === "svc-1"));
	const proposals = generateSupervisedProposals({ corpus, taskClass: "small_edit" });
	for (const p of proposals.proposals) {
		assert.equal(p.evidenceSampleSize, 0, p.proposalId);
	}
	// Unclassified/pinned observed record remains eligible for normal clean bucket behavior.
	const pinned = base("pin-1", "revision_pinned");
	const corpus2 = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [pinned],
	});
	const pe = corpus2.normalizedEntries.find((e) => e.record.experienceId === "pin-1")!;
	assert.equal(pe.bucket, "observed_clean");
	assert.equal(pe.eligibilityDimensions.causalEligible, true);
});

test("P07.4 v0.1 transition seam prepares cockpit mission dispatch only when anchor/isolation/memory/Pi-broker all verified", async (t) => {
	// Pure envelope validation with synthetic hookup; real Docker evidence is exercised in the dedicated tests above.
	const fixture = createPellizcoOfflineFixture();
	const descriptor = fixture.constitution.anchorArtifact;
	const mission: PodaMissionContract = {
		schemaVersion: 1,
		missionId: "poda-first-selfdev-readonly-observer",
		objective: "Develop PODA observability UI seam.",
		acceptanceCriteria: ["Observer is read-only and does not interrupt sessions."],
		authorizedPaths: ["src/poda/observer/**", "docs/poda/observer.md"],
		dataClass: "D0",
		budget: {
			maxTurns: 4,
			maxGenerativeProcesses: 6,
			maxGrossTokens: 100_000,
			maxNewTokens: 20_000,
			maxWallClockMs: 120_000,
			maxNativeActivityEvents: 40,
			maxAdditionalUsd: 0,
		},
		deadline: { maxWallClockMs: 120_000, deadlineAt: null },
		eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash"],
		independentVerifier: {
			verifierId: "independent-verifier-v1",
			approvedRevisionRef: "poda-controls-approved/v1",
			approvedRevisionSha: descriptor.approvedRevisionSha,
			verifierArtifactPath: "scripts/verifiers/independent.mjs",
			verifierArtifactSha256: "2".repeat(64),
			runsOutsideExecutorAuthority: true,
			executorCannotModifyVerifier: true,
		},
		humanInterventionLog: { required: true, requiredFields: ["at", "actor", "action", "reason"] },
		rollback: { strategy: "discard_workspace", snapshotRequired: true, restorePaths: ["src/poda/observer/**"] },
	};
	const version = await podaDockerProbe();
	let isolationEvidence;
	let verifierEvidence;
	if (version.code === 0) {
		try {
			isolationEvidence = await runP07DockerIsolationProbe({ rootDir: tmpdir() });
			verifierEvidence = await runP07IsolatedVerifierProbe({ rootDir: tmpdir() });
		} catch {
			// handled below via skip
		}
	}
	if (!isolationEvidence || !verifierEvidence) return t.skip("local Docker/image evidence unavailable");
	const readiness = inspectPodaV01Readiness({
		isolationEvidence,
		isolatedVerifierEvidence: verifierEvidence,
		missionContractValid: true,
		sanitizedWorkspacePlanValid: true,
		memoryIsolationPassed: true,
	});
	assert.equal(readiness.state, "ready_for_independent_review_but_not_dispatchable");
	assert.equal(readiness.liveDispatchAuthorized, false);
	assert.equal(readiness.p07aLiveActivated, false);
	assert.equal(readiness.autonomyActivated, false);
	assert.equal(readiness.evidence.dockerIsolationPassed, true);
	assert.equal(readiness.evidence.isolatedVerifierPassed, true);
	assert.ok(readiness.blockers.some((b) => /independent review/.test(b)));
	assert.equal(PODA_V01_UI_DECISIONS.doNotImplementFullUiNow, true);
	assert.ok(PODA_V01_UI_DECISIONS.visual.some((v) => /accumulated API-equivalent cost/.test(v)));
	assert.ok(PODA_V01_UI_DECISIONS.visual.some((v) => /individual per-agent streaming/.test(v)));
	assert.ok(PODA_V01_UI_DECISIONS.visual.some((v) => /quotas, tokens, cache and Engram/.test(v)));

	const anchorLoad = {
		loaded: true as const,
		source: "approved_protected_revision" as const,
		descriptor,
		artifactSha256: descriptor.anchorArtifactSha256,
		sizeBytes: 100,
		reasons: [] as string[],
	};
	const prep = preparePodaV01MissionDispatch({
		envelope: {
			schemaVersion: 1,
			cockpitRequestId: "cockpit-req-1",
			submittedAt: "2026-12-15T00:00:00.000Z",
			operatorId: "operator-1",
			missionContract: mission,
			anchorDescriptor: descriptor,
			pellizcoConstitution: fixture.constitution,
			executor: {
				executorId: "pi-commandcode-deepseek-v4.1-flash",
				harness: "pi",
				provider: "commandcode",
				model: "deepseek/deepseek-v4.1-flash",
				isolationRuntime: "docker",
				imageRef: isolationEvidence.image.immutableRef,
				inferenceSplitMechanism: P07_INFERENCE_SPLIT_EVALUATION.selectedMechanism,
			},
			cumulativeLedgerPath: "ledgers/poda-v01.json",
			memoryLayout: {
				missionId: mission.missionId,
				armId: null,
				projectGeneralIsolatedFromExperimental: true,
				controllerOwnsWrites: true,
			},
			explicitLiveAuthorizationReference: null,
		},
		protectedAnchorLoad: anchorLoad,
		isolationEvidence,
		isolatedVerifierEvidence: verifierEvidence,
		memoryIsolationPassed: true,
	});
	assert.equal(prep.state, "prepared_not_dispatched", prep.reasons.join("; "));
	assert.equal(prep.liveDispatchAuthorized, false);
	assert.equal(prep.executorLaunched, false);
	assert.equal(prep.willLaunchExecutor, false);
	assert.equal(prep.launchSpecPreview?.credentialInsideWorker, false);
	assert.equal(prep.launchSpecPreview?.brokerHoldsProviderCredential, true);
	assert.ok(prep.requiredBeforeDispatch.some((r) => /explicit operator LIVE authorization/.test(r)));

	const blocked = preparePodaV01MissionDispatch({
		envelope: {
			schemaVersion: 1,
			cockpitRequestId: "cockpit-req-2",
			submittedAt: "2026-12-15T00:00:00.000Z",
			operatorId: "operator-1",
			missionContract: mission,
			anchorDescriptor: descriptor,
			pellizcoConstitution: fixture.constitution,
			executor: {
				executorId: "pi-commandcode-deepseek-v4.1-flash",
				harness: "pi",
				provider: "commandcode",
				model: "deepseek/deepseek-v4.1-flash",
				isolationRuntime: "docker",
				imageRef: isolationEvidence.image.immutableRef,
				inferenceSplitMechanism: P07_INFERENCE_SPLIT_EVALUATION.selectedMechanism,
			},
			cumulativeLedgerPath: "ledgers/poda-v01.json",
			memoryLayout: {
				missionId: mission.missionId,
				armId: null,
				projectGeneralIsolatedFromExperimental: true,
				controllerOwnsWrites: true,
			},
			explicitLiveAuthorizationReference: null,
		},
		protectedAnchorLoad: {
			loaded: true,
			source: "approved_protected_revision",
			descriptor,
			artifactSha256: descriptor.anchorArtifactSha256,
			sizeBytes: 100,
			reasons: [],
		},
		isolationEvidence,
		isolatedVerifierEvidence: verifierEvidence,
		memoryIsolationPassed: false,
	});
	assert.equal(blocked.state, "blocked");
	assert.equal(blocked.willLaunchExecutor, false);
	assert.ok(blocked.reasons.some((r) => /memory isolation/.test(r)));
	assert.equal(P07_A_POLICY.liveExecutionAuthorized, false);
	assert.equal(P07_MODEL_REVISION_OBSERVATION.liveInferenceUsed, false);
	assert.equal(verifyPellizcoConstitutionIntegrity(fixture.constitution).valid, true);
});
