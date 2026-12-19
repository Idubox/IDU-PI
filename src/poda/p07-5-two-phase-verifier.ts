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
	/** Optional staged verification: build/test run in isolated writable copies; acceptance runs read-only on the sealed build. */
	readonly stage?: "build" | "test" | "acceptance";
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
	readonly staging?: {
		readonly staged: boolean;
		readonly sourceManifestSha256: string | null;
		readonly compiledManifestSha256: string | null;
		readonly compiledFileCount: number | null;
		readonly stages: readonly {
			readonly name: string;
			readonly containerName: string;
			readonly exitCode: number | null;
			readonly containerRemoved: boolean;
			readonly terminationConfirmed: boolean;
			readonly resultJsonSha256: string | null;
			readonly failures: readonly string[];
		}[];
	};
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

function copyWholeTree(source: string, destination: string): void {
	rmSync(destination, { recursive: true, force: true });
	mkdirSync(destination, { recursive: true });
	const skip = new Set(["node_modules", ".git", ".pnpm-store", ".codegraph"]);
	const walk = (srcDir: string, dstDir: string): void => {
		for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			if (skip.has(entry.name)) continue;
			const from = join(srcDir, entry.name);
			const to = join(dstDir, entry.name);
			if (entry.isDirectory()) {
				mkdirSync(to, { recursive: true });
				walk(from, to);
			} else if (entry.isFile()) {
				cpSync(from, to);
			}
		}
	};
	walk(source, destination);
}

function buildDistManifest(root: string): Record<string, { sha256: string | null; sizeBytes: number }> {
	const manifest: Record<string, { sha256: string | null; sizeBytes: number }> = {};
	const distRoot = join(root, "dist");
	if (!existsSync(distRoot)) return manifest;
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
	walk(distRoot);
	return manifest;
}

function manifestSha256(manifest: Readonly<Record<string, { readonly sha256: string | null; readonly sizeBytes: number }>>): string {
	const canonical = Object.keys(manifest)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${JSON.stringify(manifest[key]?.sha256 ?? null)}:${manifest[key]?.sizeBytes ?? 0}`)
		.join("\n");
	return createHash("sha256").update(canonical).digest("hex");
}

type PodaInspectState =
	| { readonly status: "present"; readonly inspect: Record<string, unknown> }
	| { readonly status: "missing"; readonly confirmedMissing: true }
	| { readonly status: "error"; readonly message: string };

async function inspectContainerStateForVerifier(docker: Docker, name: string): Promise<PodaInspectState> {
	let res: Awaited<ReturnType<Docker>>;
	try {
		res = await docker(["inspect", name]);
	} catch (err) {
		return { status: "error", message: err instanceof Error ? err.message : String(err) };
	}
	if (res.code === 0) {
		try {
			const parsed = JSON.parse(res.out) as Array<Record<string, unknown>>;
			if (parsed[0] && typeof parsed[0] === "object") return { status: "present", inspect: parsed[0] };
			return { status: "error", message: "inspect returned no container object" };
		} catch {
			return { status: "error", message: "inspect output was not valid JSON" };
		}
	}
	const out = String(res.out ?? "");
	if (/no such (object|container|image)/i.test(out)) {
		return { status: "missing", confirmedMissing: true };
	}
	return {
		status: "error",
		message: `docker inspect failed with code ${res.code ?? "null"}: ${out.slice(-300)}`,
	};
}

interface PodaSealedPhaseRun {
	readonly containerName: string;
	readonly inspect: PodaCandidatePhaseEvidence["inspect"];
	readonly exitCode: number | null;
	readonly result: Record<string, unknown> | null;
	readonly containerRemoved: boolean;
	readonly terminationConfirmed: boolean;
	readonly leftovers: readonly string[];
	readonly failures: readonly string[];
}

async function runSealedPhaseContainer(params: {
	readonly docker: Docker;
	readonly imageRef: string;
	readonly verificationRoot: string;
	readonly phaseLabel: string;
	readonly containerName: string;
	readonly runId: string;
	readonly mounts: readonly { readonly source: string; readonly target: string; readonly readOnly: boolean }[];
	readonly commands: readonly PodaVerifierCommandSpec[];
	readonly runnerBytes: Buffer;
	readonly protectedFiles?: readonly { readonly targetName: string; readonly sourcePath: string }[];
	readonly missionId: string;
	readonly openStdin?: boolean;
}): Promise<PodaSealedPhaseRun> {
	const docker = params.docker;
	const failures: string[] = [];
	const verifierMountDir = join(params.verificationRoot, `verifier-${params.phaseLabel}`);
	rmSync(verifierMountDir, { recursive: true, force: true });
	mkdirSync(verifierMountDir, { recursive: true });
	writeFileSync(join(verifierMountDir, "runner.cjs"), params.runnerBytes);
	writeFileSync(
		join(verifierMountDir, "commands.json"),
		JSON.stringify({ schemaVersion: 1, missionId: params.missionId, commands: params.commands }, null, 2),
		"utf8",
	);
	for (const file of params.protectedFiles ?? []) {
		writeFileSync(join(verifierMountDir, file.targetName), readFileSync(file.sourcePath));
	}
	let inspectSummary: PodaCandidatePhaseEvidence["inspect"] = null;
	let exitCode: number | null = null;
	let result: Record<string, unknown> | null = null;
	let containerRemoved = false;
	let terminationConfirmed = false;
	let leftovers: string[] = [];
	let rawOutput: string | null = null;
	let runnerToken: string | null = null;
	let containerCreated = false;
	try {
		const created = await docker(
			buildP07HardenedDockerCreateArgs({
				name: params.containerName,
				runId: params.runId,
				imageRef: params.imageRef,
				mounts: [
					...params.mounts,
					{ source: verifierMountDir, target: "/verifier", readOnly: true },
				],
				command: ["node", "/verifier/runner.cjs"],
				tmpfsSizeMb: 32,
				pidsLimit: 64,
				memoryMb: 384,
				cpus: 1,
				openStdin: params.openStdin !== false,
			}),
		);
		if (created.code !== 0) {
			throw new Error(`container create failed: ${created.out.slice(-500)}`);
		}
		containerCreated = true;
		const beforeState = await inspectContainerStateForVerifier(docker, params.containerName);
		if (beforeState.status !== "present") {
			throw new Error(
				beforeState.status === "missing"
					? "container disappeared before start"
					: `Docker inspect before start failed: ${beforeState.message}`,
			);
		}
		inspectSummary = summarizeInspect(beforeState.inspect);
		runnerToken = randomBytes(16).toString("hex");
		const started = await docker(["start", "-a", "-i", params.containerName], {
			input: `${runnerToken}\n`,
			maxOut: 2_000_000,
		});
		exitCode = started.code;
		rawOutput = started.out;
		const afterStartState = await inspectContainerStateForVerifier(docker, params.containerName);
		if (afterStartState.status === "present") {
			const state = (afterStartState.inspect.State ?? {}) as Record<string, unknown>;
			if (state.Running === false) {
				terminationConfirmed = true;
			} else {
				failures.push("phase container was still running after execution completed");
			}
		} else if (afterStartState.status === "missing") {
			failures.push("phase container disappeared before termination could be positively confirmed");
		} else {
			failures.push(`Docker inspect after execution failed: ${afterStartState.message}`);
		}
	} catch (err) {
		failures.push(err instanceof Error ? err.message : String(err));
	} finally {
		try {
			await docker(["rm", "-f", params.containerName]);
		} catch (err) {
			failures.push(`docker rm failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		const afterRemoval = await inspectContainerStateForVerifier(docker, params.containerName);
		if (afterRemoval.status === "missing") {
			containerRemoved = true;
		} else if (afterRemoval.status === "present") {
			failures.push("phase container remains present after forced removal");
		} else {
			failures.push(`container removal could not be positively confirmed: ${afterRemoval.message}`);
		}
		await removeLab(params.runId, docker).catch((err: unknown) => {
			failures.push(`removeLab failed: ${err instanceof Error ? err.message : String(err)}`);
		});
		try {
			const left = await docker(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${params.runId}`]);
			if (left.code !== 0) {
				failures.push(`leftover container query failed with code ${left.code ?? "null"}`);
			} else {
				leftovers = left.out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
			}
		} catch (err) {
			failures.push(`leftover container query failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (leftovers.length > 0) failures.push(`leftover containers found: ${leftovers.join(",")}`);
		if (!containerRemoved) failures.push("phase container removal not positively confirmed");
		if (!terminationConfirmed) failures.push("phase container termination not positively confirmed");
	}
	if (runnerToken && rawOutput !== null) {
		const marker = `PODA_CANDIDATE_PHASE_RESULT:${runnerToken}:`;
		const sealedLines = String(rawOutput)
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.startsWith(marker));
		if (sealedLines.length === 1) {
			try {
				result = JSON.parse(sealedLines[0].slice(marker.length)) as Record<string, unknown>;
			} catch {
				failures.push("sealed runner result was not valid JSON");
				result = null;
			}
		} else {
			failures.push(`sealed runner result marker count was ${sealedLines.length} (expected 1)`);
		}
	} else if (runnerToken === null) {
		failures.push("runner token was not generated");
	}
	if (result !== null) {
		const isolation = result.isolation as Record<string, unknown> | undefined;
		if (!isolation || isolation.reapSupported !== true || isolation.allOtherProcessesTerminated !== true) {
			failures.push("runner did not positively confirm descendant termination");
		}
	}
	// Collection is irrevocably withheld unless termination and removal are both
	// positively confirmed and there are no indeterminate Docker states.
	if (failures.length > 0 || !containerRemoved || !terminationConfirmed) {
		result = null;
	}
	return {
		containerName: params.containerName,
		inspect: inspectSummary,
		exitCode,
		result,
		containerRemoved,
		terminationConfirmed,
		leftovers,
		failures,
	};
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
	const outDir = join(verificationRoot, "candidate-out");
	mkdirSync(protectedDir, { recursive: true });
	mkdirSync(outDir, { recursive: true });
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
	const runnerBytes = readFileSync(candidateExecutor.localPath);
	const loadedProtectedFiles: Array<{ targetName: string; sourcePath: string }> = [];
	const protectedEvidence: Array<{ targetName: string; artifactPath: string; artifactSha256: string }> = [];
	for (const protectedArtifact of options.protectedArtifacts ?? []) {
		const loaded = loadArtifact(protectedArtifact.source, protectedDir, protectedArtifact.targetName.replace(/[^a-z0-9_-]/gi, "-"));
		loadedProtectedFiles.push({ targetName: protectedArtifact.targetName, sourcePath: loaded.localPath });
		protectedEvidence.push({
			targetName: protectedArtifact.targetName,
			artifactPath: loaded.artifactPath,
			artifactSha256: loaded.artifactSha256,
		});
	}
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const runId = `p07-5-verify-${randomUUID().slice(0, 8)}`;
	const staged = effectiveCriteria.commands.some((command) => command.stage !== undefined);
	let containerName = `poda-p07-5-verify-${runId}`;
	let exitCode: number | null = null;
	let inspectSummary: PodaCandidatePhaseEvidence["inspect"] = null;
	let containerRemoved = false;
	let leftovers: string[] = [];
	let result: Record<string, unknown> | null = null;
	let resultJsonSha256: string | null = null;
	let evaluationWorkspace = candidateWorkspace;
	const stageFailures: string[] = [];
	let stagingEvidence: NonNullable<PodaTwoPhaseVerificationEvidence["staging"]> = {
		staged: false,
		sourceManifestSha256: null,
		compiledManifestSha256: null,
		compiledFileCount: null,
		stages: [],
	};
	const validateStageIsolation = (label: string, inspect: PodaCandidatePhaseEvidence["inspect"], expectReadOnlyWorkspace: boolean): void => {
		if (!inspect) {
			stageFailures.push(`${label}: container inspect missing`);
			return;
		}
		if (inspect.networkMode !== "none") stageFailures.push(`${label}: network mode ${inspect.networkMode || "missing"} != none`);
		if (inspect.user !== "1000:1000") stageFailures.push(`${label}: did not run as uid 1000`);
		if (!inspect.readonlyRootfs) stageFailures.push(`${label}: rootfs not read-only`);
		if (inspect.mounts.some((mount) => mount.destination === "/verifier" && !mount.readOnly)) {
			stageFailures.push(`${label}: verifier mount was not read-only`);
		}
		if (expectReadOnlyWorkspace && inspect.mounts.some((mount) => mount.destination === "/workspace" && !mount.readOnly)) {
			stageFailures.push(`${label}: acceptance workspace was not mounted read-only`);
		}
	};
	if (staged) {
		const buildCommands = effectiveCriteria.commands.filter((command) => command.stage === "build");
		const testCommands = effectiveCriteria.commands.filter((command) => command.stage === "test");
		const acceptanceCommands = effectiveCriteria.commands.filter((command) => command.stage === "acceptance");
		const otherCommands = effectiveCriteria.commands.filter(
			(command) => command.stage !== "build" && command.stage !== "test" && command.stage !== "acceptance",
		);
		if (buildCommands.length === 0) stageFailures.push("staged verification requires at least one build command");
		if (acceptanceCommands.length === 0) stageFailures.push("staged verification requires at least one acceptance command");
		if (otherCommands.length > 0) stageFailures.push("staged verification has commands without a known stage");
		const buildWorkspace = join(verificationRoot, "stage-build-workspace");
		const sealedBuildWorkspace = join(verificationRoot, "sealed-build");
		const testWorkspace = join(verificationRoot, "stage-test-workspace");
		const initialSourceManifest = buildManifest(options.workspacePath);
		copyWorkspace(options.workspacePath, buildWorkspace);
		const depMounts = options.dependencySourceDir
			? [{ source: options.dependencySourceDir, target: "/workspace/node_modules", readOnly: true }]
			: [];
		let buildRun: PodaSealedPhaseRun | null = null;
		if (buildCommands.length > 0) {
			buildRun = await runSealedPhaseContainer({
				docker,
				imageRef: image.immutableRef,
				verificationRoot,
				phaseLabel: "build",
				containerName: `poda-p07-5-verify-${runId}-build`,
				runId: `${runId}-build`,
				mounts: [
					{ source: buildWorkspace, target: "/workspace", readOnly: false },
					...depMounts,
				],
				commands: buildCommands,
				runnerBytes,
				missionId: options.missionId,
			});
			stageFailures.push(...buildRun.failures.map((failure) => `build: ${failure}`));
			validateStageIsolation("build", buildRun.inspect, false);
			if (buildRun.exitCode !== 0) stageFailures.push(`build stage exited ${buildRun.exitCode ?? "unknown"}`);
		}
		copyWholeTree(buildWorkspace, sealedBuildWorkspace);
		// A read-only workspace mount cannot create a nested mountpoint for the
		// read-only dependency mount; materialize the empty directory in the sealed tree.
		if (options.dependencySourceDir) {
			mkdirSync(join(sealedBuildWorkspace, "node_modules"), { recursive: true });
		}
		const sealedSourceManifest = buildManifest(sealedBuildWorkspace);
		const compiledManifest = buildDistManifest(sealedBuildWorkspace);
		const sourceManifestSha256 = manifestSha256(sealedSourceManifest);
		const compiledManifestSha256 = manifestSha256(compiledManifest);
		const compiledFileCount = Object.keys(compiledManifest).length;
		if (sourceManifestSha256 !== manifestSha256(initialSourceManifest)) {
			stageFailures.push("build stage modified source files; sealed source differs from reviewed candidate source");
		}
		if (compiledFileCount === 0) {
			stageFailures.push("build stage produced no compiled artifacts under dist/");
		}
		evaluationWorkspace = sealedBuildWorkspace;
		stagingEvidence = {
			staged: true,
			sourceManifestSha256,
			compiledManifestSha256,
			compiledFileCount,
			stages: [],
		};
		const pushStage = (name: string, run: PodaSealedPhaseRun) => {
			stagingEvidence = {
				...stagingEvidence,
				stages: [
					...stagingEvidence.stages,
					{
						name,
						containerName: run.containerName,
						exitCode: run.exitCode,
						containerRemoved: run.containerRemoved,
						terminationConfirmed: run.terminationConfirmed,
						resultJsonSha256: run.result ? sha256Bytes(Buffer.from(`${JSON.stringify(run.result, null, 2)}\n`, "utf8")) : null,
						failures: run.failures,
					},
				],
			};
		};
		let testRun: PodaSealedPhaseRun | null = null;
		let acceptanceRun: PodaSealedPhaseRun | null = null;
		if (buildRun) pushStage("build", buildRun);
		const buildAcceptable = Boolean(buildRun && buildRun.result !== null && buildRun.exitCode === 0 && stageFailures.length === 0);
		if (buildAcceptable && testCommands.length > 0) {
			copyWholeTree(sealedBuildWorkspace, testWorkspace);
			testRun = await runSealedPhaseContainer({
				docker,
				imageRef: image.immutableRef,
				verificationRoot,
				phaseLabel: "test",
				containerName: `poda-p07-5-verify-${runId}-test`,
				runId: `${runId}-test`,
				mounts: [
					{ source: testWorkspace, target: "/workspace", readOnly: false },
					...depMounts,
				],
				commands: testCommands,
				runnerBytes,
				missionId: options.missionId,
			});
			stageFailures.push(...testRun.failures.map((failure) => `test: ${failure}`));
			validateStageIsolation("test", testRun.inspect, false);
			if (testRun.exitCode !== 0) stageFailures.push(`test stage exited ${testRun.exitCode ?? "unknown"}`);
			pushStage("test", testRun);
		}
		const testsAcceptable = stageFailures.length === 0 && (!testCommands.length || Boolean(testRun && testRun.result !== null && testRun.exitCode === 0));
		if (buildAcceptable && testsAcceptable) {
			acceptanceRun = await runSealedPhaseContainer({
				docker,
				imageRef: image.immutableRef,
				verificationRoot,
				phaseLabel: "acceptance",
				containerName: `poda-p07-5-verify-${runId}-acceptance`,
				runId: `${runId}-acceptance`,
				mounts: [
					{ source: sealedBuildWorkspace, target: "/workspace", readOnly: true },
					...depMounts,
				],
				commands: acceptanceCommands,
				runnerBytes,
				protectedFiles: loadedProtectedFiles,
				missionId: options.missionId,
			});
			stageFailures.push(...acceptanceRun.failures.map((failure) => `acceptance: ${failure}`));
			validateStageIsolation("acceptance", acceptanceRun.inspect, true);
			if (acceptanceRun.exitCode !== 0) stageFailures.push(`acceptance stage exited ${acceptanceRun.exitCode ?? "unknown"}`);
			pushStage("acceptance", acceptanceRun);
		}
		const finalCompiled = buildDistManifest(sealedBuildWorkspace);
		const finalSource = buildManifest(sealedBuildWorkspace);
		if (manifestSha256(finalCompiled) !== compiledManifestSha256 || manifestSha256(finalSource) !== sourceManifestSha256) {
			stageFailures.push("sealed build artifacts changed during test or acceptance stages");
		}
		if (acceptanceRun) {
			containerName = acceptanceRun.containerName;
			exitCode = acceptanceRun.exitCode;
			inspectSummary = acceptanceRun.inspect;
			containerRemoved = acceptanceRun.containerRemoved;
			leftovers = [...acceptanceRun.leftovers];
		} else {
			containerRemoved = true;
			leftovers = [];
		}
		const stageRuns = [buildRun, testRun, acceptanceRun].filter((run): run is PodaSealedPhaseRun => run !== null);
		const allStageResultsPresent =
			buildRun?.result !== null &&
			buildRun?.result !== undefined &&
			(!testCommands.length || (testRun?.result !== null && testRun?.result !== undefined)) &&
			acceptanceRun?.result !== null &&
			acceptanceRun?.result !== undefined;
		if (allStageResultsPresent && stageFailures.length === 0) {
			const commandResults = new Map<string, unknown>();
			for (const run of stageRuns) {
				const commands = Array.isArray(run.result?.commands) ? (run.result?.commands as Array<Record<string, unknown>>) : [];
				for (const entry of commands) {
					if (entry && typeof entry.id === "string") commandResults.set(entry.id, entry);
				}
			}
			const acceptanceResult = acceptanceRun?.result ?? {};
			const acceptanceIsolation = (acceptanceResult.isolation ?? {}) as Record<string, unknown>;
			const combinedIsolation: Record<string, unknown> = { ...acceptanceIsolation };
			const allStagesRemoved = stageRuns.every((run) => run.containerRemoved);
			const allStagesTerminated = stageRuns.every((run) => run.terminationConfirmed);
			if (!allStagesRemoved || !allStagesTerminated) {
				stageFailures.push("not all staged containers were positively terminated and removed");
			}
			if (stageFailures.length === 0) {
				result = {
					...acceptanceResult,
					commands: effectiveCriteria.commands.map((command) => commandResults.get(command.id)).filter(Boolean),
					isolation: {
						...combinedIsolation,
						allOtherProcessesTerminated:
							allStageResultsPresent &&
							stageRuns.every(
								(run) =>
									(run.result?.isolation as Record<string, unknown> | undefined)?.allOtherProcessesTerminated === true,
							),
					},
					stagedExecution: {
						stages: stageRuns.map((run) => ({
							containerName: run.containerName,
							exitCode: run.exitCode,
							containerRemoved: run.containerRemoved,
							terminationConfirmed: run.terminationConfirmed,
						})),
						sourceManifestSha256,
						compiledManifestSha256,
					},
				};
			}
		} else {
			stageFailures.push("one or more staged phase results were missing or withheld");
		}
	} else {
		copyWorkspace(options.workspacePath, candidateWorkspace);
		const phase = await runSealedPhaseContainer({
			docker,
			imageRef: image.immutableRef,
			verificationRoot,
			phaseLabel: "candidate",
			containerName,
			runId,
			mounts: [
				{ source: candidateWorkspace, target: "/workspace", readOnly: false },
				...(options.dependencySourceDir
					? [{ source: options.dependencySourceDir, target: "/workspace/node_modules", readOnly: true }]
					: []),
			],
			commands: effectiveCriteria.commands,
			runnerBytes,
			protectedFiles: loadedProtectedFiles,
			missionId: options.missionId,
		});
		stageFailures.push(...phase.failures);
		validateStageIsolation("candidate", phase.inspect, false);
		exitCode = phase.exitCode;
		inspectSummary = phase.inspect;
		containerRemoved = phase.containerRemoved;
		leftovers = [...phase.leftovers];
		result = phase.result;
		evaluationWorkspace = candidateWorkspace;
	}
	const resultPath = join(outDir, "result.json");
	if (result !== null) {
		const bytes = Buffer.from(`${JSON.stringify(result, null, 2)}\n`, "utf8");
		writeFileSync(resultPath, bytes);
		resultJsonSha256 = sha256Bytes(bytes);
	} else {
		rmSync(resultPath, { force: true });
	}

	const workspaceManifest = buildManifest(evaluationWorkspace);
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
		workspaceRoot: evaluationWorkspace,
		changedFiles,
		sealedBuild: stagingEvidence.staged
			? {
					sourceManifestSha256: stagingEvidence.sourceManifestSha256,
					compiledManifestSha256: stagingEvidence.compiledManifestSha256,
					compiledFileCount: stagingEvidence.compiledFileCount,
					stages: stagingEvidence.stages,
				}
			: null,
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
	const reasons: string[] = [...stageFailures];
	if (!result) reasons.push("candidate phase result missing");
	if (!verdict) reasons.push("protected evaluator verdict missing");
	if (stagingEvidence.staged && stageFailures.length > 0) {
		reasons.push("staged verification failed closed before/at acceptance");
	}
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
		staging: stagingEvidence,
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
