import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "../src/lab.js";
import { runPodaTwoPhaseVerification, type PodaVerifierCriteria } from "../src/poda/p07-5-two-phase-verifier.js";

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
	const version = await runDocker(["version", "--format", "{{.Server.Version}}"]);
	if (version.code !== 0) return t.skip("Docker daemon unavailable");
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

test("P07.5 two-phase verifier rejects a tampered verifier artifact and an unauthorized file change", async (t) => {
	const version = await runDocker(["version", "--format", "{{.Server.Version}}"]);
	if (version.code !== 0) return t.skip("Docker daemon unavailable");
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
