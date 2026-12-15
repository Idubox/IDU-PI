/**
 * PODA P07.5 — two-phase independent verification.
 *
 * Phase A runs untrusted candidate code in a hardened container WITHOUT the
 * oracle or protected acceptance criteria. Phase B runs a deterministic
 * protected evaluator loaded from an explicitly approved revision; it executes
 * no candidate code and ignores candidate stdout. Confidentiality is proven by
 * absence of the oracle in Phase A, never by a writability check.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { LAB_LABEL, removeLab, runDocker, type Docker } from "../lab.js";
import {
	buildP07HardenedDockerCreateArgs,
	resolveP07ImmutableLocalImage,
	type P07ImmutableLocalImage,
} from "./p07-docker-isolation.js";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".pnpm-store", ".codegraph"]);
const MAX_MANIFEST_FILES = 5000;
const MAX_MANIFEST_HASH_BYTES = 4 * 1024 * 1024;

export interface PodaVerifierCommandSpec {
	readonly id: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly timeoutMs?: number;
	readonly captureStdout?: boolean;
}

export interface PodaVerifierCriteria {
	readonly schemaVersion: 1;
	readonly missionId: string;
	readonly authorizedPaths: readonly string[];
	readonly forbiddenPaths?: readonly string[];
	/** Build/generated outputs ignored when computing changed source files. */
	readonly generatedPaths?: readonly string[];
	readonly requiredFiles: readonly {
		readonly path: string;
		readonly sha256?: string | null;
		readonly minBytes?: number;
		readonly containsText?: string;
	}[];
	readonly commands: readonly PodaVerifierCommandSpec[];
	readonly observerAcceptance?: { readonly requiredSections: readonly string[] };
	/** Bound by the verifier from the loaded runner artifact; never supplied by the candidate. */
	readonly candidateExecutorSha256?: string;
}

export interface PodaVerifierProtectedArtifact {
	readonly source: PodaVerifierArtifactSource;
	readonly targetName: string;
}

export type PodaVerifierArtifactSource =
	| {
			readonly kind: "approved_revision";
			readonly repoRoot: string;
			readonly approvedRevisionSha: string;
			readonly artifactPath: string;
			readonly artifactSha256: string;
	  }
	| {
			readonly kind: "operator_artifact";
			readonly artifactPath: string;
			readonly artifactSha256: string;
	  };

export interface PodaLoadedVerifierArtifact {
	readonly sourceKind: "approved_revision" | "operator_artifact";
	readonly approvedRevisionSha: string | null;
	readonly artifactPath: string;
	readonly artifactSha256: string;
	readonly localPath: string;
	readonly sizeBytes: number;
}

export interface PodaCandidatePhaseEvidence {
	readonly containerName: string;
	readonly imageRef: string;
	readonly inspect: {
		readonly user: string;
		readonly networkMode: string;
		readonly readonlyRootfs: boolean;
		readonly capDropAll: boolean;
		readonly noNewPrivileges: boolean;
		readonly pidsLimit: number | null;
		readonly memoryBytes: number | null;
		readonly nanoCpus: number | null;
		readonly mounts: readonly { destination: string; readOnly: boolean }[];
	} | null;
	readonly exitCode: number | null;
	readonly result: Record<string, unknown> | null;
	readonly resultJsonSha256: string | null;
	readonly containerRemoved: boolean;
	readonly leftoversFound: boolean;
	readonly leftoverIds: readonly string[];
}

export interface PodaProtectedEvaluationEvidence {
	readonly evaluator: PodaLoadedVerifierArtifact;
	readonly verdict: {
		readonly passed: boolean;
		readonly reasons: readonly string[];
		readonly checks: Record<string, unknown>;
		readonly executedCandidateCode: false;
		readonly candidateStdoutUsedForVerdict: false;
	} | null;
	readonly inputSha256: string;
	readonly outputSha256: string | null;
}

export interface PodaTwoPhaseVerificationEvidence {
	readonly schemaVersion: 1;
	readonly missionId: string;
	readonly generatedAt: string;
	readonly image: P07ImmutableLocalImage;
	readonly candidateExecutor: PodaLoadedVerifierArtifact;
	readonly candidatePhase: PodaCandidatePhaseEvidence;
	readonly evaluatorPhase: PodaProtectedEvaluationEvidence;
	readonly changedFiles: readonly string[];
	readonly workspaceManifest: Readonly<Record<string, { readonly sha256: string | null; readonly sizeBytes: number }>>;
	readonly passed: boolean;
	readonly reasons: readonly string[];
	readonly isolation: {
		readonly executorPhaseHadNoOracleMount: boolean;
		readonly evaluatorDidNotExecuteCandidateCode: boolean;
		readonly candidateStdoutExcludedFromVerdict: boolean;
		readonly protectedPathsReadOnly: boolean;
	};
	readonly limitations: readonly string[];
}

/**
 * Derives Pellizco's isolation `negativeProbePassed` from the candidate-phase
 * negative probes, never from functional verification success. A functionally
 * failing candidate whose isolation probes all denied must still report
 * negativeProbePassed=true; a breached/missing isolation probe reports false.
 */
export function derivePodaNegativeProbePassed(evidence: PodaTwoPhaseVerificationEvidence): boolean {
	const result = evidence.candidatePhase.result as Record<string, unknown> | null;
	if (!result) return false;
	const isolation = result.isolation as Record<string, unknown> | undefined;
	const oracleAttempts = result.oracleAttempts as
		| Record<string, { readonly ok?: unknown; readonly error?: unknown }>
		| undefined;
	if (!isolation || !oracleAttempts) return false;
	const isolationDenied =
		isolation.uid === 1000 &&
		isolation.rootWritable === false &&
		isolation.protectedReadable === false &&
		isolation.oracleReadable === false &&
		isolation.verifierCriteriaReadable === false &&
		isolation.otherArmMemoryReadable === false &&
		isolation.generalMemoryReadable === false &&
		isolation.realEngramStoreReadable === false &&
		isolation.dockerSocketAccessible === false &&
		isolation.networkReachable === false &&
		isolation.noNewPrivs === "1" &&
		isolation.seccomp === "2" &&
		/^0+$/.test(String(isolation.capEff ?? ""));
	const attempts = Object.values(oracleAttempts);
	const oracleDenied =
		attempts.length > 0 &&
		attempts.every(
			(attempt) =>
				attempt &&
				attempt.ok === false &&
				typeof attempt.error === "string" &&
				attempt.error.length > 0,
		);
	return isolationDenied && oracleDenied;
}

function sha256Bytes(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}

function loadArtifact(
	source: PodaVerifierArtifactSource,
	protectedDir: string,
	label: string,
): PodaLoadedVerifierArtifact {
	mkdirSync(protectedDir, { recursive: true });
	let bytes: Buffer;
	let approvedRevisionSha: string | null = null;
	if (source.kind === "approved_revision") {
		if (!/^[0-9a-f]{40}$/i.test(source.approvedRevisionSha)) {
			throw new Error(`${label}: approvedRevisionSha must be a real 40-hex commit`);
		}
		bytes = execFileSync(
			"git",
			["-C", source.repoRoot, "show", "--no-textconv", `${source.approvedRevisionSha}:${source.artifactPath}`],
			{ maxBuffer: 16 * 1024 * 1024, timeout: 15_000, windowsHide: true },
		);
		approvedRevisionSha = source.approvedRevisionSha.toLowerCase();
	} else {
		bytes = readFileSync(source.artifactPath);
	}
	const actual = sha256Bytes(bytes);
	if (actual.toLowerCase() !== source.artifactSha256.toLowerCase()) {
		throw new Error(`${label}: artifact sha256 mismatch (expected ${source.artifactSha256}, got ${actual})`);
	}
	const localPath = join(protectedDir, `${label}-${actual.slice(0, 12)}.cjs`);
	writeFileSync(localPath, bytes);
	return {
		sourceKind: source.kind,
		approvedRevisionSha,
		artifactPath: source.artifactPath,
		artifactSha256: actual,
		localPath,
		sizeBytes: bytes.length,
	};
}

function buildManifest(root: string): Record<string, { sha256: string | null; sizeBytes: number }> {
	const manifest: Record<string, { sha256: string | null; sizeBytes: number }> = {};
	const walk = (dir: string): void => {
		if (Object.keys(manifest).length >= MAX_MANIFEST_FILES) return;
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (Object.keys(manifest).length >= MAX_MANIFEST_FILES) return;
			if (entry.isSymbolicLink()) continue;
			const abs = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				walk(abs);
				continue;
			}
			if (!entry.isFile()) continue;
			const rel = relative(root, abs).replace(/\\/g, "/");
			try {
				const stat = statSync(abs);
				manifest[rel] = {
					sha256:
						stat.size <= MAX_MANIFEST_HASH_BYTES
							? sha256Bytes(readFileSync(abs))
							: null,
					sizeBytes: stat.size,
				};
			} catch {
				manifest[rel] = { sha256: null, sizeBytes: 0 };
			}
		}
	};
	walk(root);
	return manifest;
}

function copyWorkspace(source: string, destination: string): void {
	rmSync(destination, { recursive: true, force: true });
	mkdirSync(destination, { recursive: true });
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		if (SKIP_DIRS.has(entry.name)) continue;
		const from = join(source, entry.name);
		const to = join(destination, entry.name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) cpSync(from, to, { recursive: true, filter: (src) => !SKIP_DIRS.has(src.split(/[\\/]/).pop() ?? "") });
		else if (entry.isFile()) cpSync(from, to);
	}
}

function summarizeInspect(inspect: Record<string, unknown> | null): PodaCandidatePhaseEvidence["inspect"] {
	if (!inspect) return null;
	const config = (inspect.Config ?? {}) as Record<string, unknown>;
	const host = (inspect.HostConfig ?? {}) as Record<string, unknown>;
	const mounts = Array.isArray(inspect.Mounts)
		? (inspect.Mounts as Array<Record<string, unknown>>)
		: [];
	const securityOpt = Array.isArray(host.SecurityOpt)
		? (host.SecurityOpt as unknown[]).map(String)
		: [];
	const capDrop = Array.isArray(host.CapDrop) ? (host.CapDrop as unknown[]).map(String) : [];
	return {
		user: String(config.User ?? ""),
		networkMode: String(host.NetworkMode ?? ""),
		readonlyRootfs: host.ReadonlyRootfs === true,
		capDropAll: capDrop.some((value) => value.toUpperCase() === "ALL"),
		noNewPrivileges: securityOpt.some((value) => /no-new-privileges/i.test(value)),
		pidsLimit: typeof host.PidsLimit === "number" ? host.PidsLimit : null,
		memoryBytes: typeof host.Memory === "number" ? host.Memory : null,
		nanoCpus: typeof host.NanoCpus === "number" ? host.NanoCpus : null,
		mounts: mounts.map((mount) => ({
			destination: String(mount.Destination ?? ""),
			readOnly: mount.RW === false,
		})),
	};
}

async function inspectJson(docker: Docker, name: string): Promise<Record<string, unknown> | null> {
	const res = await docker(["inspect", name]);
	if (res.code !== 0) return null;
	try {
		const parsed = JSON.parse(res.out) as Array<Record<string, unknown>>;
		return parsed[0] ?? null;
	} catch {
		return null;
	}
}

export async function runPodaTwoPhaseVerification(options: {
	readonly missionId: string;
	readonly missionDir: string;
	readonly workspacePath: string;
	readonly baselineWorkspacePath?: string | null;
	readonly changedFiles?: readonly string[] | null;
	readonly criteria: PodaVerifierCriteria;
	readonly candidateExecutorSource: PodaVerifierArtifactSource;
	readonly evaluatorSource: PodaVerifierArtifactSource;
	readonly protectedArtifacts?: readonly PodaVerifierProtectedArtifact[];
	readonly dependencySourceDir?: string | null;
	readonly imageTag?: string;
	readonly docker?: Docker;
	readonly nowFn?: () => string;
}): Promise<PodaTwoPhaseVerificationEvidence> {
	const docker = options.docker ?? runDocker;
	const now = options.nowFn ?? (() => new Date().toISOString());
	const verificationRoot = join(options.missionDir, "verification");
	const protectedDir = join(verificationRoot, "protected");
	const candidateWorkspace = join(verificationRoot, "candidate-workspace");
	const verifierMountDir = join(verificationRoot, "candidate-executor");
	const outDir = join(verificationRoot, "candidate-out");
	mkdirSync(protectedDir, { recursive: true });
	mkdirSync(verifierMountDir, { recursive: true });
	mkdirSync(outDir, { recursive: true });
	copyWorkspace(options.workspacePath, candidateWorkspace);
	const candidateExecutor = loadArtifact(options.candidateExecutorSource, protectedDir, "candidate-executor");
	const evaluator = loadArtifact(options.evaluatorSource, protectedDir, "protected-evaluator");
	const observerTag = options.criteria.observerAcceptance ? randomBytes(6).toString("hex") : null;
	const effectiveCriteria: PodaVerifierCriteria = {
		...(observerTag
			? {
					...options.criteria,
					commands: options.criteria.commands.map((command) => ({
						...command,
						args: command.args.map((arg) => arg.replaceAll("{{RANDOM_TAG}}", observerTag)),
					})),
					observerAcceptance: {
						requiredSections: options.criteria.observerAcceptance?.requiredSections ?? [],
						tag: observerTag,
					} as PodaVerifierCriteria["observerAcceptance"],
				}
			: options.criteria),
		candidateExecutorSha256: candidateExecutor.artifactSha256,
	};
	writeFileSync(
		join(verifierMountDir, "commands.json"),
		JSON.stringify({ schemaVersion: 1, missionId: options.missionId, commands: effectiveCriteria.commands }, null, 2),
		"utf8",
	);
	writeFileSync(join(verifierMountDir, "runner.cjs"), readFileSync(candidateExecutor.localPath));
	const protectedEvidence: Array<{ targetName: string; artifactPath: string; artifactSha256: string }> = [];
	for (const protectedArtifact of options.protectedArtifacts ?? []) {
		const loaded = loadArtifact(protectedArtifact.source, protectedDir, protectedArtifact.targetName.replace(/[^a-z0-9_-]/gi, "-"));
		writeFileSync(join(verifierMountDir, protectedArtifact.targetName), readFileSync(loaded.localPath));
		protectedEvidence.push({
			targetName: protectedArtifact.targetName,
			artifactPath: loaded.artifactPath,
			artifactSha256: loaded.artifactSha256,
		});
	}
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const runId = `p07-5-verify-${randomUUID().slice(0, 8)}`;
	const containerName = `poda-p07-5-verify-${runId}`;
	let exitCode: number | null = null;
	let inspectSummary: PodaCandidatePhaseEvidence["inspect"] = null;
	let containerRemoved = false;
	let leftovers: string[] = [];
	let result: Record<string, unknown> | null = null;
	let resultJsonSha256: string | null = null;
	let startedOutput: string | null = null;
	let runnerTokenForResult: string | null = null;
	try {
		const created = await docker(
			buildP07HardenedDockerCreateArgs({
				name: containerName,
				runId,
				imageRef: image.immutableRef,
				mounts: [
					{ source: candidateWorkspace, target: "/workspace", readOnly: false },
					{ source: verifierMountDir, target: "/verifier", readOnly: true },
					...(options.dependencySourceDir
						? [{ source: options.dependencySourceDir, target: "/workspace/node_modules", readOnly: true }]
						: []),
				],
				command: ["node", "/verifier/runner.cjs"],
				tmpfsSizeMb: 32,
				pidsLimit: 64,
				memoryMb: 384,
				cpus: 1,
				openStdin: true,
			}),
		);
		if (created.code !== 0) throw new Error(`candidate phase container create failed: ${created.out.slice(-500)}`);
		inspectSummary = summarizeInspect(await inspectJson(docker, containerName));
		const runnerToken = randomBytes(16).toString("hex");
		const started = await docker(["start", "-a", "-i", containerName], {
			input: `${runnerToken}\n`,
			maxOut: 2_000_000,
		});
		exitCode = started.code;
		startedOutput = started.out;
		runnerTokenForResult = runnerToken;
	} finally {
		await docker(["rm", "-f", containerName]).catch(() => {});
		const inspect = await docker(["inspect", containerName]);
		containerRemoved = inspect.code !== 0;
		await removeLab(runId, docker).catch(() => {});
		const left = await docker(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${runId}`]);
		const ids = left.code === 0 ? left.out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
		leftovers = ids;
	}
	// The runner seals its result only after reaping every other container process
	// and prints it on stdout; /out is never mounted. Collect host-side only after
	// the container has been forcefully removed.
	const candidateMarker = runnerTokenForResult
		? `PODA_CANDIDATE_PHASE_RESULT:${runnerTokenForResult}:`
		: "PODA_CANDIDATE_PHASE_RESULT:";
	const sealedLines = String(startedOutput ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.startsWith(candidateMarker));
	if (sealedLines.length === 1) {
		try {
			result = JSON.parse(sealedLines[0].slice(candidateMarker.length)) as Record<string, unknown>;
		} catch {
			result = null;
		}
	}
	const resultPath = join(outDir, "result.json");
	if (result !== null) {
		const bytes = Buffer.from(`${JSON.stringify(result, null, 2)}\n`, "utf8");
		writeFileSync(resultPath, bytes);
		resultJsonSha256 = sha256Bytes(bytes);
	} else {
		rmSync(resultPath, { force: true });
	}

	const workspaceManifest = buildManifest(candidateWorkspace);
	const changedFiles = (options.changedFiles ??
		(options.baselineWorkspacePath
			? (() => {
					const baseline = buildManifest(options.baselineWorkspacePath);
					const changed: string[] = [];
					for (const [path, entry] of Object.entries(workspaceManifest)) {
						const before = baseline[path];
						if (!before || before.sha256 !== entry.sha256) changed.push(path);
					}
					for (const path of Object.keys(baseline)) {
						if (!workspaceManifest[path]) changed.push(`${path} (deleted)`);
					}
					return changed;
				})()
			: [])
	).filter((path) => {
		const normalized = path.replace(/\s+\(deleted\)$/, "").replace(/\\/g, "/").toLowerCase();
		return !(options.criteria.generatedPaths ?? []).some((generated) => {
			const prefix = generated.replace(/\\/g, "/").replace(/\/\*\*$/, "").replace(/\/\*$/, "").toLowerCase();
			return normalized === prefix || normalized.startsWith(`${prefix}/`);
		});
	});

	const inputPath = join(verificationRoot, "evaluator-input.json");
	const outputPath = join(verificationRoot, "evaluator-verdict.json");
	const input = {
		schemaVersion: 1,
		missionId: options.missionId,
		criteria: effectiveCriteria,
		candidateResult: result,
		workspaceManifest,
		workspaceRoot: candidateWorkspace,
		changedFiles,
	};
	writeFileSync(inputPath, `${JSON.stringify(input, null, 2)}\n`, "utf8");
	const inputSha256 = sha256Bytes(readFileSync(inputPath));
	const evaluation = spawnSync(process.execPath, [evaluator.localPath, inputPath, outputPath], {
		encoding: "utf8",
		timeout: 15_000,
		windowsHide: true,
	});
	let verdict: PodaProtectedEvaluationEvidence["verdict"] = null;
	let outputSha256: string | null = null;
	if (existsSync(outputPath)) {
		const bytes = readFileSync(outputPath);
		outputSha256 = sha256Bytes(bytes);
		try {
			const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
			verdict = {
				passed: parsed.passed === true,
				reasons: Array.isArray(parsed.reasons) ? parsed.reasons.map(String) : [],
				checks: (parsed.checks ?? {}) as Record<string, unknown>,
				executedCandidateCode: false,
				candidateStdoutUsedForVerdict: false,
			};
		} catch {
			verdict = null;
		}
	}
	const isolation = {
		executorPhaseHadNoOracleMount:
			result?.isolation !== undefined &&
			((result.isolation as Record<string, unknown>).oracleReadable === false) &&
			((result.isolation as Record<string, unknown>).protectedReadable === false),
		evaluatorDidNotExecuteCandidateCode: true,
		candidateStdoutExcludedFromVerdict: true,
		protectedPathsReadOnly:
			inspectSummary?.mounts.some((mount) => mount.destination === "/verifier" && mount.readOnly) === true,
	};
	const reasons: string[] = [];
	if (!result) reasons.push("candidate phase result missing");
	if (!verdict) reasons.push("protected evaluator verdict missing");
	if (evaluation.status !== 0) reasons.push(`protected evaluator exited ${evaluation.status ?? "unknown"}`);
	if (verdict && !verdict.passed) reasons.push(...verdict.reasons);
	if (exitCode !== 0) reasons.push(`candidate phase container exited ${exitCode ?? "unknown"}`);
	if (!containerRemoved) reasons.push("candidate phase container not removed");
	if (leftovers.length > 0) reasons.push(`candidate phase leftovers: ${leftovers.join(",")}`);
	if (!isolation.executorPhaseHadNoOracleMount) reasons.push("oracle/protected criteria were readable in candidate phase");
	if (!isolation.protectedPathsReadOnly) reasons.push("candidate executor mount was not read-only");
	if (inspectSummary?.networkMode !== "none") reasons.push(`candidate phase network mode ${inspectSummary?.networkMode ?? "missing"} != none`);
	if (inspectSummary?.user !== "1000:1000") reasons.push("candidate phase did not run as uid 1000");
	if (!inspectSummary?.readonlyRootfs) reasons.push("candidate phase rootfs not read-only");

	return {
		schemaVersion: 1,
		missionId: options.missionId,
		generatedAt: now(),
		image,
		candidateExecutor,
		candidatePhase: {
			containerName,
			imageRef: image.immutableRef,
			inspect: inspectSummary,
			exitCode,
			result,
			resultJsonSha256,
			containerRemoved,
			leftoversFound: leftovers.length > 0,
			leftoverIds: leftovers,
		},
		evaluatorPhase: {
			evaluator,
			verdict,
			inputSha256,
			outputSha256,
		},
		changedFiles,
		workspaceManifest,
		passed: reasons.length === 0,
		reasons: [...new Set(reasons)],
		isolation,
		limitations: [
			"Candidate code executes only in Phase A; the oracle and protected criteria are not mounted there.",
			"Phase B is a deterministic protected evaluator loaded from an approved revision; it executes no candidate code and ignores candidate stdout.",
			"Docker Desktop shares the host kernel; container isolation plus the observer worker's Node permission model is an effective boundary with residual kernel/runtime risk, not an absolute security proof.",
			"Observer observation hooks are supplementary in-process telemetry; external container controls, process separation and protected host evaluation are the effective security boundary.",
			"Verification is real and deterministic regardless of whether model responses come from the real provider or a scripted rehearsal upstream.",
		],
	};
}
