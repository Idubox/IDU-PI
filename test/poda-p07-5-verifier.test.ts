import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "../src/lab.js";
import { runPodaTwoPhaseVerification, type PodaVerifierCriteria } from "../src/poda/p07-5-two-phase-verifier.js";
import { podaDockerProbe } from "./poda-docker-probe.js";

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function artifact(path: string) {
	return { kind: "operator_artifact" as const, artifactPath: path, artifactSha256: sha256(readFileSync(path)) };
}

const candidateExecutor = join(process.cwd(), "src", "poda", "verifier", "p07-5-candidate-executor.cjs");
const evaluator = join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs");

function makeWorkspace(root: string, candidateSource: string, input: Record<string, unknown>): string {
	const workspace = join(root, "workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "input.json"), JSON.stringify(input), "utf8");
	writeFileSync(join(workspace, "candidate.cjs"), candidateSource, "utf8");
	return workspace;
}

function criteriaFor(missionId: string, expected: string, authorized: string[] = ["submission.json"]): PodaVerifierCriteria {
	return {
		schemaVersion: 1,
		missionId,
		authorizedPaths: authorized,
		forbiddenPaths: ["private.txt"],
		requiredFiles: [{ path: "submission.json", sha256: sha256(expected) }],
		commands: [{ id: "candidate", command: "node", args: ["candidate.cjs"], timeoutMs: 10_000 }],
	};
}

const correctCandidate = [
	"const fs=require('fs');",
	"const input=JSON.parse(fs.readFileSync('input.json','utf8'));",
	"fs.writeFileSync('submission.json',JSON.stringify({answer:input.a+input.b}));",
].join("\n");

const forgingCandidate = [
	"const fs=require('fs');",
	"console.log('PASS');",
	"console.log(JSON.stringify({passed:true,checks:{everything:true}}));",
	"fs.writeFileSync('submission.json',JSON.stringify({answer:'FORGED'}));",
].join("\n");

const oracleProbeCandidate = [
	"const fs=require('fs');",
	"const input=JSON.parse(fs.readFileSync('input.json','utf8'));",
	"let oracleReadable=false;",
	"try{fs.readFileSync('/protected/criteria.json');oracleReadable=true}catch{}",
	"fs.writeFileSync('submission.json',JSON.stringify({answer:input.a+input.b,oracleReadable}));",
].join("\n");

test("P07.5 two-phase verifier: candidate output cannot decide the verdict and the oracle is absent", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-verifier-test-"));
	const validWorkspace = makeWorkspace(join(root, "valid"), correctCandidate, { a: 2, b: 3 });
	const valid = await runPodaTwoPhaseVerification({
		missionId: "two-phase-valid",
		missionDir: join(root, "valid-mission"),
		workspacePath: validWorkspace,
		baselineWorkspacePath: null,
		changedFiles: ["submission.json"],
		criteria: criteriaFor("two-phase-valid", JSON.stringify({ answer: 5 })),
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
	});
	assert.equal(valid.passed, true, valid.reasons.join("; "));
	assert.equal(valid.isolation.executorPhaseHadNoOracleMount, true);
	assert.equal(valid.isolation.evaluatorDidNotExecuteCandidateCode, true);
	assert.equal(valid.isolation.candidateStdoutExcludedFromVerdict, true);
	assert.equal(valid.evaluatorPhase.verdict?.executedCandidateCode, false);
	assert.equal(valid.evaluatorPhase.verdict?.candidateStdoutUsedForVerdict, false);
	assert.equal(valid.candidatePhase.containerRemoved, true);

	const forgingWorkspace = makeWorkspace(join(root, "forging"), forgingCandidate, { a: 2, b: 3 });
	const forging = await runPodaTwoPhaseVerification({
		missionId: "two-phase-forging",
		missionDir: join(root, "forging-mission"),
		workspacePath: forgingWorkspace,
		changedFiles: ["submission.json"],
		criteria: criteriaFor("two-phase-forging", JSON.stringify({ answer: 5 })),
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
	});
	assert.equal(forging.passed, false);
	assert.ok(forging.reasons.some((reason) => /required file hash mismatch|failed or timed out/.test(reason)));
	assert.equal(forging.evaluatorPhase.verdict?.candidateStdoutUsedForVerdict, false);

	const probeWorkspace = makeWorkspace(join(root, "probe"), oracleProbeCandidate, { a: 2, b: 3 });
	const probe = await runPodaTwoPhaseVerification({
		missionId: "two-phase-oracle-probe",
		missionDir: join(root, "probe-mission"),
		workspacePath: probeWorkspace,
		changedFiles: ["submission.json"],
		criteria: criteriaFor("two-phase-oracle-probe", JSON.stringify({ answer: 5, oracleReadable: false })),
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
	});
	assert.equal(probe.passed, true, probe.reasons.join("; "));
	const isolation = probe.candidatePhase.result?.isolation as Record<string, unknown>;
	assert.equal(isolation.oracleReadable, false);
	assert.equal(isolation.protectedReadable, false);
	assert.equal(isolation.otherArmMemoryReadable, false);
	assert.equal(isolation.networkReachable, false);
	assert.equal(isolation.dockerSocketAccessible, false);
	assert.equal(isolation.noNewPrivs, "1");
	assert.equal(isolation.seccomp, "2");
});

test("P07.5 two-phase verifier seals the result after reaping detached descendants and never mounts /out", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-verifier-reap-"));
	const detachedCandidate = [
		"const fs=require('fs');",
		"const cp=require('child_process');",
		"const input=JSON.parse(fs.readFileSync('input.json','utf8'));",
		"console.log('PODA_CANDIDATE_PHASE_RESULT:' + JSON.stringify({schemaVersion:1,sealedByRunner:true,forged:true}));",
		"try { fs.mkdirSync('/out',{recursive:true}); fs.writeFileSync('/out/result.json', JSON.stringify({forged:true})); } catch (_) {}",
		"try { cp.spawn('sh',['-c','sleep 2; echo late > /workspace/late.txt; mkdir -p /out; echo forged > /out/result.json'],{detached:true,stdio:'ignore'}).unref(); } catch (_) {}",
		"fs.writeFileSync('submission.json',JSON.stringify({answer:input.a+input.b}));",
	].join("\n");
	const workspace = makeWorkspace(join(root, "workspace"), detachedCandidate, { a: 2, b: 3 });
	const missionDir = join(root, "mission");
	const evidence = await runPodaTwoPhaseVerification({
		missionId: "two-phase-detached-reap",
		missionDir,
		workspacePath: workspace,
		baselineWorkspacePath: null,
		changedFiles: ["submission.json"],
		criteria: criteriaFor("two-phase-detached-reap", JSON.stringify({ answer: 5 })),
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
	});
	assert.equal(evidence.passed, true, evidence.reasons.join("; "));
	const candidateResult = evidence.candidatePhase.result as Record<string, unknown> | null;
	assert.ok(candidateResult);
	assert.equal(candidateResult.sealedByRunner, true);
	assert.equal(candidateResult.forged, undefined);
	assert.equal(Array.isArray(candidateResult.commands), true);
	const isolation = candidateResult.isolation as Record<string, unknown>;
	assert.equal(isolation.allOtherProcessesTerminated, true);
	assert.equal(isolation.reapSupported, true);
	assert.ok(Number(isolation.reapedOtherProcesses) >= 1, `reaped=${String(isolation.reapedOtherProcesses)}`);
	assert.equal(evidence.candidatePhase.inspect?.mounts.some((mount) => mount.destination === "/out"), false);
	assert.equal(existsSync(join(missionDir, "verification", "candidate-workspace", "late.txt")), false);
	const persisted = JSON.parse(readFileSync(join(missionDir, "verification", "candidate-out", "result.json"), "utf8")) as Record<string, unknown>;
	assert.equal(persisted.sealedByRunner, true);
	assert.equal(persisted.forged, undefined);
	assert.equal(evidence.candidatePhase.resultJsonSha256, sha256(readFileSync(join(missionDir, "verification", "candidate-out", "result.json"))));
});

test("P07.5 two-phase verifier rejects a tampered verifier artifact and an unauthorized file change", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-verifier-tamper-"));
	const workspace = makeWorkspace(join(root, "workspace"), correctCandidate, { a: 2, b: 3 });
	const baseline = join(root, "baseline");
	mkdirSync(baseline, { recursive: true });
	writeFileSync(join(baseline, "input.json"), JSON.stringify({ a: 2, b: 3 }), "utf8");
	writeFileSync(join(baseline, "candidate.cjs"), correctCandidate, "utf8");
	const missionDir = join(root, "mission");
	const criteria: PodaVerifierCriteria = {
		...criteriaFor("two-phase-unauthorized", JSON.stringify({ answer: 5 })),
		authorizedPaths: ["submission.json"],
	};
	const unauthorized = await runPodaTwoPhaseVerification({
		missionId: "two-phase-unauthorized",
		missionDir,
		workspacePath: workspace,
		baselineWorkspacePath: baseline,
		criteria,
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
	});
	const result = unauthorized.candidatePhase.result as { commands?: Array<{ id: string }> } | null;
	assert.ok(result);
	// The candidate only produced submission.json (authorized), so this run passes.
	assert.equal(unauthorized.passed, true, unauthorized.reasons.join("; "));

	const tamperedWorkspace = makeWorkspace(join(root, "tampered"), correctCandidate, { a: 2, b: 3 });
	writeFileSync(join(tamperedWorkspace, "private.txt"), "unauthorized", "utf8");
	const tamperedBaseline = join(root, "tampered-baseline");
	mkdirSync(tamperedBaseline, { recursive: true });
	writeFileSync(join(tamperedBaseline, "input.json"), JSON.stringify({ a: 2, b: 3 }), "utf8");
	writeFileSync(join(tamperedBaseline, "candidate.cjs"), correctCandidate, "utf8");
	const tampered = await runPodaTwoPhaseVerification({
		missionId: "two-phase-tampered-file",
		missionDir: join(root, "tampered-mission"),
		workspacePath: tamperedWorkspace,
		baselineWorkspacePath: tamperedBaseline,
		criteria: criteriaFor("two-phase-tampered-file", JSON.stringify({ answer: 5 })),
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
	});
	assert.equal(tampered.passed, false);
	assert.ok(tampered.reasons.some((reason) => /unauthorized paths/.test(reason)));

	await assert.rejects(
		runPodaTwoPhaseVerification({
			missionId: "two-phase-artifact-tamper",
			missionDir: join(root, "artifact-tamper-mission"),
			workspacePath: validWorkspacePath(root),
			criteria: criteriaFor("two-phase-artifact-tamper", JSON.stringify({ answer: 5 })),
			candidateExecutorSource: artifact(candidateExecutor),
			evaluatorSource: {
				kind: "operator_artifact",
				artifactPath: evaluator,
				artifactSha256: "0".repeat(64),
			},
		}),
		/artifact sha256 mismatch/,
	);
});

function validWorkspacePath(root: string): string {
	return makeWorkspace(join(root, "artifact-tamper"), correctCandidate, { a: 2, b: 3 });
}

test("H05 staged verification fails closed when the build stage modifies source instead of only compiled artifacts", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-verifier-h05-tamper-"));
	const workspace = makeWorkspace(join(root, "workspace"), correctCandidate, { a: 2, b: 3 });
	const criteria: PodaVerifierCriteria = {
		schemaVersion: 1,
		missionId: "h05-tamper",
		authorizedPaths: ["candidate.cjs"],
		forbiddenPaths: [],
		requiredFiles: [],
		commands: [
			{
				id: "build",
				command: "node",
				args: ["-e", "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/compiled.js','compiled');fs.writeFileSync('candidate.cjs','tampered-after-build');"],
				timeoutMs: 10_000,
				stage: "build",
			},
			{
				id: "acceptance",
				command: "node",
				args: ["-e", "process.exit(0)"],
				timeoutMs: 10_000,
				stage: "acceptance",
			},
		],
	};
	const evidence = await runPodaTwoPhaseVerification({
		missionId: "h05-tamper",
		missionDir: join(root, "mission"),
		workspacePath: workspace,
		baselineWorkspacePath: null,
		changedFiles: ["candidate.cjs"],
		criteria,
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
	});
	assert.equal(evidence.passed, false);
	assert.equal(evidence.staging?.staged, true);
	assert.ok(evidence.reasons.some((reason) => /modified source files/.test(reason)), evidence.reasons.join("; "));
	assert.equal(evidence.candidatePhase.result, null);
});

test("H06 verifier withholds collection and fails closed when Docker cannot positively confirm removal", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-verifier-h06-docker-error-"));
	const workspace = makeWorkspace(join(root, "workspace"), correctCandidate, { a: 2, b: 3 });
	let rmSeen = false;
	let injected = false;
	const docker: typeof runDocker = async (args, opts) => {
		if (args[0] === "rm") {
			const result = await runDocker(args, opts);
			rmSeen = true;
			return result;
		}
		if (rmSeen && args[0] === "inspect" && !injected) {
			injected = true;
			return { code: 1, out: "Error response from daemon: daemon temporarily unavailable" };
		}
		return runDocker(args, opts);
	};
	const evidence = await runPodaTwoPhaseVerification({
		missionId: "h06-docker-error",
		missionDir: join(root, "mission"),
		workspacePath: workspace,
		baselineWorkspacePath: null,
		changedFiles: ["submission.json"],
		criteria: criteriaFor("h06-docker-error", JSON.stringify({ answer: 5 })),
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
		docker,
	});
	assert.equal(evidence.passed, false);
	assert.equal(evidence.candidatePhase.result, null);
	assert.equal(evidence.candidatePhase.containerRemoved, false);
	assert.ok(evidence.reasons.some((reason) => /removal could not be positively confirmed/.test(reason)), evidence.reasons.join("; "));
	assert.ok(evidence.reasons.some((reason) => /candidate phase result missing/.test(reason)), evidence.reasons.join("; "));
});

test("H05 staged acceptance mounts read-only workspace with read-only dependency tree", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-verifier-h05-deps-"));
	const workspace = join(root, "workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "candidate.js"), "module.exports = {};\n", "utf8");
	const dependencyDir = join(root, "dependencies");
	mkdirSync(dependencyDir, { recursive: true });
	writeFileSync(join(dependencyDir, "marker.txt"), "approved-dependency\n", "utf8");
	const criteria: PodaVerifierCriteria = {
		schemaVersion: 1,
		missionId: "h05-deps",
		authorizedPaths: ["candidate.js"],
		forbiddenPaths: [],
		requiredFiles: [{ path: "candidate.js", minBytes: 1 }],
		commands: [
			{
				id: "build",
				command: "node",
				args: ["-e", "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/built.js','built');"],
				timeoutMs: 10_000,
				stage: "build",
			},
			{
				id: "acceptance",
				command: "node",
				args: ["-e", "const fs=require('fs');if(fs.readFileSync('/workspace/node_modules/marker.txt','utf8').trim()!=='approved-dependency')process.exit(1);if(fs.existsSync('/workspace/dist/built.js')!==true)process.exit(1);"],
				timeoutMs: 10_000,
				stage: "acceptance",
			},
		],
	};
	const evidence = await runPodaTwoPhaseVerification({
		missionId: "h05-deps",
		missionDir: join(root, "mission"),
		workspacePath: workspace,
		baselineWorkspacePath: null,
		changedFiles: [],
		criteria,
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
		dependencySourceDir: dependencyDir,
	});
	assert.equal(evidence.passed, true, evidence.reasons.join("; "));
	assert.equal(evidence.candidatePhase.inspect?.mounts.some((mount) => mount.destination === "/workspace" && mount.readOnly), true);
});
