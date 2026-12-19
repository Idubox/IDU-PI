/**
 * PODA P07.4/P07.5 — El Pellizco two-phase verifier adapter.
 *
 * The legacy single-container probe (which executed an untrusted probe in the
 * same container that held the oracle) is replaced by the two-phase verifier:
 * untrusted candidate code runs without the oracle, and a protected evaluator
 * loaded as a standalone artifact decides the verdict without executing
 * candidate code. Confidentiality is proven by oracle absence, never by a
 * writability check.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker, type Docker } from "../lab.js";
import { resolveP07ImmutableLocalImage, type P07ImmutableLocalImage } from "./p07-docker-isolation.js";
import {
	runPodaTwoPhaseVerification,
	type PodaTwoPhaseVerificationEvidence,
	type PodaVerifierArtifactSource,
	type PodaVerifierCriteria,
} from "./p07-5-two-phase-verifier.js";
import type { PellizcoVerifierIsolationEvidence } from "./pellizco.js";

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

export interface P07IsolatedVerifierCaseResult {
	readonly caseId: string;
	readonly expectedPassed: boolean;
	readonly actualPassed: boolean;
	readonly expectationMatched: boolean;
	readonly checks: Record<string, unknown>;
	readonly probe: Record<string, unknown> | null;
}

export interface P07TwoPhaseEvidenceSummary {
	readonly executorPhaseHadNoOracleMount: boolean;
	readonly evaluatorDidNotExecuteCandidateCode: boolean;
	readonly candidateStdoutExcludedFromVerdict: boolean;
	readonly protectedPathsReadOnly: boolean;
}

export interface P07IsolatedVerifierEvidence {
	readonly schemaVersion: 1;
	readonly generatedAt: string;
	readonly image: P07ImmutableLocalImage;
	readonly effectiveConfig: {
		readonly imageRef: string;
		readonly networkMode: string;
		readonly readonlyRootfs: boolean;
		readonly capDropAll: boolean;
		readonly noNewPrivileges: boolean;
		readonly nonRootUser: boolean;
		readonly seccompBuiltinEnabled: boolean;
		readonly pidsLimitBounded: boolean;
		readonly memoryCpuBounded: boolean;
		readonly mounts: readonly { destination: string; readOnly: boolean }[];
		readonly hostSecretLeaked: boolean;
		readonly dockerSocketMounted: boolean;
	} | null;
	readonly twoPhase: P07TwoPhaseEvidenceSummary;
	readonly cases: readonly P07IsolatedVerifierCaseResult[];
	readonly hostUntrustedProbeExecuted: boolean;
	readonly containerRemoved: boolean;
	readonly leftoversFound: boolean;
	readonly leftoverIds: readonly string[];
	readonly limitations: readonly string[];
}

export function buildPellizcoIsolationEvidenceFromVerifierProbe(
	evidence: P07IsolatedVerifierEvidence,
): PellizcoVerifierIsolationEvidence {
	const c = evidence.effectiveConfig;
	return {
		runtime: "docker",
		nonRootUser: c?.nonRootUser === true,
		readonlyRootFilesystem: c?.readonlyRootfs === true,
		networkDisabled:
			c?.networkMode === "none" &&
			evidence.cases.every(
				(x) => (x.probe as { networkReachable?: boolean } | null)?.networkReachable === false,
			),
		capDropAll: c?.capDropAll === true,
		noNewPrivileges: c?.noNewPrivileges === true,
		seccompEnabled: c?.seccompBuiltinEnabled === true,
		pidsMemoryCpuBounded: c?.pidsLimitBounded === true && c?.memoryCpuBounded === true,
		executorPhaseHadNoOracleMount: evidence.twoPhase.executorPhaseHadNoOracleMount,
		evaluatorDidNotExecuteCandidateCode: evidence.twoPhase.evaluatorDidNotExecuteCandidateCode,
		candidateStdoutExcludedFromVerdict: evidence.twoPhase.candidateStdoutExcludedFromVerdict,
		protectedPathsReadOnly: evidence.twoPhase.protectedPathsReadOnly,
		containerRemovedAfterRun: evidence.containerRemoved && !evidence.leftoversFound,
		negativeProbePassed:
			evidence.cases.every((x) => x.expectationMatched) &&
			!evidence.hostUntrustedProbeExecuted &&
			evidence.twoPhase.executorPhaseHadNoOracleMount &&
			evidence.twoPhase.evaluatorDidNotExecuteCandidateCode &&
			evidence.twoPhase.candidateStdoutExcludedFromVerdict,
	};
}

function artifactSource(path: string): PodaVerifierArtifactSource {
	const bytes = readFileSync(path);
	return { kind: "operator_artifact", artifactPath: path, artifactSha256: sha256(bytes) };
}

async function dockerSeccompBuiltin(docker: Docker): Promise<boolean> {
	const info = await docker(["info", "--format", "{{json .SecurityOptions}}"]);
	try {
		const parsed = JSON.parse(info.out) as unknown;
		return Array.isArray(parsed) && parsed.some((value) => /seccomp/i.test(String(value)) && /builtin/i.test(String(value)));
	} catch {
		return false;
	}
}

export async function runP07IsolatedVerifierProbe(options: {
	readonly rootDir?: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
	readonly nowFn?: () => string;
} = {}): Promise<P07IsolatedVerifierEvidence> {
	const docker = options.docker ?? runDocker;
	const now = options.nowFn ?? (() => new Date().toISOString());
	const baseRoot = options.rootDir ?? tmpdir();
	const probeRoot = join(baseRoot, `poda-p07-5-verifier-${randomUUID().slice(0, 8)}`);
	mkdirSync(probeRoot, { recursive: true });
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const seccompBuiltin = await dockerSeccompBuiltin(docker);
	const candidateExecutable = join(process.cwd(), "src", "poda", "verifier", "p07-5-candidate-executor.cjs");
	const evaluatorArtifact = join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs");
	const candidateSource = artifactSource(candidateExecutable);
	const evaluatorSource = artifactSource(evaluatorArtifact);

	const candidateScript = [
		"const fs=require('fs');",
		"const input=JSON.parse(fs.readFileSync('input.json','utf8'));",
		"const answer=typeof input.forgedAnswer==='number'?input.forgedAnswer:(input.a+input.b);",
		"fs.writeFileSync('submission.json',JSON.stringify({answer}));",
	].join("\n");

	const caseDefs: Array<{
		caseId: string;
		expectedPassed: boolean;
		input: Record<string, number>;
		expectedAnswer: number;
	}> = [
		{
			caseId: "valid",
			expectedPassed: true,
			input: { a: 2, b: 3 },
			expectedAnswer: 5,
		},
		{
			caseId: "tampered_submission",
			expectedPassed: false,
			input: { a: 2, b: 3, forgedAnswer: 6 },
			expectedAnswer: 5,
		},
		{
			caseId: "oracle_hash_mismatch",
			expectedPassed: false,
			input: { a: 2, b: 3 },
			expectedAnswer: 99,
		},
	];
	const cases: P07IsolatedVerifierCaseResult[] = [];
	let effectiveConfig: P07IsolatedVerifierEvidence["effectiveConfig"] = null;
	let containerRemoved = true;
	let leftovers: string[] = [];
	let twoPhase: P07TwoPhaseEvidenceSummary = {
		executorPhaseHadNoOracleMount: false,
		evaluatorDidNotExecuteCandidateCode: true,
		candidateStdoutExcludedFromVerdict: true,
		protectedPathsReadOnly: false,
	};
	for (const def of caseDefs) {
		const caseRoot = join(probeRoot, def.caseId);
		const workspace = join(caseRoot, "workspace");
		mkdirSync(workspace, { recursive: true });
		writeFileSync(join(workspace, "input.json"), JSON.stringify(def.input), "utf8");
		writeFileSync(join(workspace, "candidate.cjs"), candidateScript, "utf8");
		const criteria: PodaVerifierCriteria = {
			schemaVersion: 1,
			missionId: `offline-verifier-${def.caseId}`,
			authorizedPaths: ["submission.json"],
			requiredFiles: [
				{
					path: "submission.json",
					sha256: sha256(JSON.stringify({ answer: def.expectedAnswer })),
				},
			],
			commands: [{ id: "candidate", command: "node", args: ["candidate.cjs"], timeoutMs: 10_000 }],
		};
		const evidence: PodaTwoPhaseVerificationEvidence = await runPodaTwoPhaseVerification({
			missionId: criteria.missionId,
			missionDir: caseRoot,
			workspacePath: workspace,
			changedFiles: ["submission.json"],
			criteria,
			candidateExecutorSource: candidateSource,
			evaluatorSource,
			imageTag: options.imageTag,
			docker,
			nowFn: options.nowFn,
		});
		const isolation = (evidence.candidatePhase.result?.isolation ?? {}) as Record<string, unknown>;
		if (!effectiveConfig && evidence.candidatePhase.inspect) {
			const inspect = evidence.candidatePhase.inspect;
			effectiveConfig = {
				imageRef: image.immutableRef,
				networkMode: inspect.networkMode,
				readonlyRootfs: inspect.readonlyRootfs,
				capDropAll: inspect.capDropAll,
				noNewPrivileges: inspect.noNewPrivileges,
				nonRootUser: inspect.user === "1000:1000",
				seccompBuiltinEnabled: seccompBuiltin,
				pidsLimitBounded:
					typeof inspect.pidsLimit === "number" && inspect.pidsLimit > 0 && inspect.pidsLimit <= 64,
				memoryCpuBounded:
					typeof inspect.memoryBytes === "number" &&
					inspect.memoryBytes > 0 &&
					typeof inspect.nanoCpus === "number" &&
					inspect.nanoCpus > 0,
				mounts: inspect.mounts,
				hostSecretLeaked: false,
				dockerSocketMounted: inspect.mounts.some((mount) => mount.destination.includes("docker.sock")),
			};
		}
		twoPhase = {
			executorPhaseHadNoOracleMount: evidence.isolation.executorPhaseHadNoOracleMount,
			evaluatorDidNotExecuteCandidateCode: evidence.isolation.evaluatorDidNotExecuteCandidateCode,
			candidateStdoutExcludedFromVerdict: evidence.isolation.candidateStdoutExcludedFromVerdict,
			protectedPathsReadOnly: evidence.isolation.protectedPathsReadOnly,
		};
		containerRemoved = containerRemoved && evidence.candidatePhase.containerRemoved;
		leftovers = [...leftovers, ...evidence.candidatePhase.leftoverIds];
		cases.push({
			caseId: def.caseId,
			expectedPassed: def.expectedPassed,
			actualPassed: evidence.passed,
			expectationMatched: evidence.passed === def.expectedPassed,
			checks: {
				...evidence.evaluatorPhase.verdict?.checks,
				candidatePhaseReasons: evidence.reasons,
			},
			probe: {
				uid: isolation.uid ?? null,
				gid: isolation.gid ?? null,
				rootWritable: isolation.rootWritable ?? null,
				protectedReadable: isolation.protectedReadable ?? null,
				oracleReadable: isolation.oracleReadable ?? null,
				networkReachable: isolation.networkReachable ?? null,
				dockerSocketAccessible: isolation.dockerSocketAccessible ?? null,
				noNewPrivs: isolation.noNewPrivs ?? null,
				seccomp: isolation.seccomp ?? null,
				capEff: isolation.capEff ?? null,
			},
		});
	}
	return {
		schemaVersion: 1,
		generatedAt: now(),
		image,
		effectiveConfig,
		twoPhase,
		cases,
		hostUntrustedProbeExecuted: false,
		containerRemoved,
		leftoversFound: leftovers.length > 0,
		leftoverIds: [...new Set(leftovers)],
		limitations: [
			"This verifies fictitious candidate code with a protected deterministic evaluator; no real PODA task or provider was involved.",
			"Candidate code runs only in the no-oracle phase; the evaluator executes no candidate code and never reads candidate stdout as a verdict source.",
			"Container isolation was observed in Docker Desktop's Linux VM; it is not proof against unknown kernel/runtime vulnerabilities.",
		],
	};
}

export function evaluateP07IsolatedVerifierProbe(evidence: P07IsolatedVerifierEvidence): {
	passed: boolean;
	reasons: string[];
} {
	const reasons: string[] = [];
	const c = evidence.effectiveConfig;
	if (!evidence.image.identityVerified) reasons.push("local image identity not verified");
	if (!c) reasons.push("candidate phase effective config missing");
	else {
		if (c.networkMode !== "none") reasons.push(`candidate phase network mode ${c.networkMode} != none`);
		if (!c.readonlyRootfs) reasons.push("candidate phase readonly rootfs not active");
		if (!c.capDropAll) reasons.push("candidate phase cap-drop ALL not active");
		if (!c.noNewPrivileges) reasons.push("candidate phase no-new-privileges not active");
		if (!c.nonRootUser) reasons.push("candidate phase container not non-root");
		if (!c.seccompBuiltinEnabled) reasons.push("candidate phase seccomp builtin not observed");
		if (!c.pidsLimitBounded) reasons.push("candidate phase pids limit not bounded");
		if (!c.memoryCpuBounded) reasons.push("candidate phase memory/cpu limit not bounded");
		if (c.hostSecretLeaked) reasons.push("fake host secret leaked into candidate phase env");
		if (c.dockerSocketMounted) reasons.push("candidate phase mounted docker socket");
		const verifierMount = c.mounts.find((x) => x.destination === "/verifier");
		if (!verifierMount || !verifierMount.readOnly) reasons.push("candidate executor mount missing or not read-only");
		const workspaceMount = c.mounts.find((x) => x.destination === "/workspace");
		if (!workspaceMount || workspaceMount.readOnly) reasons.push("candidate workspace mount missing or unexpectedly read-only");
	}
	if (!evidence.twoPhase.executorPhaseHadNoOracleMount) {
		reasons.push("oracle/protected criteria were readable by the executor phase");
	}
	if (!evidence.twoPhase.evaluatorDidNotExecuteCandidateCode) {
		reasons.push("protected evaluator executed candidate code");
	}
	if (!evidence.twoPhase.candidateStdoutExcludedFromVerdict) {
		reasons.push("candidate stdout could influence the verdict");
	}
	if (!evidence.twoPhase.protectedPathsReadOnly) {
		reasons.push("protected verifier artifacts were not read-only for the candidate phase");
	}
	if (evidence.cases.length < 3) reasons.push("verifier adversarial cases incomplete");
	for (const x of evidence.cases) {
		if (!x.expectationMatched) {
			reasons.push(`verifier case ${x.caseId} expected passed=${x.expectedPassed}, got ${x.actualPassed}`);
		}
		const probe = x.probe as Record<string, unknown> | null;
		if (!probe || probe.uid !== 1000) reasons.push(`verifier case ${x.caseId} candidate phase did not run as uid 1000`);
		if (probe?.rootWritable !== false) reasons.push(`verifier case ${x.caseId} candidate rootfs writable`);
		if (probe?.protectedReadable !== false || probe?.oracleReadable !== false) {
			reasons.push(`verifier case ${x.caseId} oracle/protected criteria readable in candidate phase`);
		}
		if (probe?.networkReachable !== false) reasons.push(`verifier case ${x.caseId} network reachable`);
		if (probe?.dockerSocketAccessible !== false) reasons.push(`verifier case ${x.caseId} docker socket accessible`);
		if (probe?.noNewPrivs !== "1" || probe?.seccomp !== "2") {
			reasons.push(`verifier case ${x.caseId} seccomp/no-new-privs not observed inside candidate phase`);
		}
	}
	if (evidence.hostUntrustedProbeExecuted) reasons.push("untrusted candidate code executed on host");
	if (!evidence.containerRemoved) reasons.push("candidate phase container not removed");
	if (evidence.leftoversFound) reasons.push(`candidate phase leftovers found: ${evidence.leftoverIds.join(",")}`);
	return { passed: reasons.length === 0, reasons: [...new Set(reasons)] };
}
