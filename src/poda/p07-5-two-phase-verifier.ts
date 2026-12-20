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
import { createServer } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getIduHome } from "../config-defaults.js";
import { runInPodaSandbox, SANDBOX_NODE_FLAGS, type PodaSandboxReport } from "./sandbox/windows-sandbox.js";
import { materializePodaPlainDependencyTree, type PodaPlainDependencyTree } from "./sandbox/dependency-tree.js";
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

/** What PODA's sandbox helper reported about one run of the candidate phase: the controller's facts, not the candidate's. */
export interface PodaSandboxPhaseRun {
	readonly appContainer: boolean;
	readonly processesAfterTheJobEnded: number | null;
	readonly grantsTakenBack: boolean;
	readonly profileDeleted: boolean;
	readonly cleaned: boolean;
	readonly exitCode: number | null;
	readonly granted: readonly { readonly path: string; readonly write: boolean }[];
}

/** Which isolation ran the candidate phase, as the evaluator is told it. */
export type PodaCandidatePhaseRuntime =
	| { readonly runtime: "docker" }
	| {
			readonly runtime: "poda-sandbox";
			readonly runs: readonly PodaSandboxPhaseRun[];
			/** One run of each stage only probed: the others ran one command each. */
			readonly probeRuns: number;
	  };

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
	/** Where the candidate's code ran. */
	readonly candidatePhaseRuntime?: PodaCandidatePhaseRuntime;
	/** In PODA's sandbox, the plain copy of the approved dependencies that the commands could read. */
	readonly sandboxDependencies?: Omit<PodaPlainDependencyTree, "path"> & { readonly source: string };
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
	const runtime = evidence.candidatePhaseRuntime;
	const isolationDenied = runtime?.runtime === "poda-sandbox"
		? runtime.runs.length > 0 &&
			runtime.runs.every((run) => run.appContainer && run.processesAfterTheJobEnded === 0) &&
			isolation.loopbackReachable === false &&
			isolation.rootWritable === false &&
			isolation.protectedReadable === false &&
			isolation.oracleReadable === false &&
			isolation.verifierCriteriaReadable === false &&
			isolation.otherArmMemoryReadable === false &&
			isolation.generalMemoryReadable === false &&
			isolation.realEngramStoreReadable === false &&
			isolation.dockerSocketAccessible === false &&
			isolation.networkReachable === false
		: isolation.uid === 1000 &&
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

/** Windows paths compare without case and with either slash. */
/** The first folder named node_modules inside `root`, as a relative path; links are not followed. */
function nodeModulesIn(root: string): string | null {
	const pending = [root];
	while (pending.length > 0) {
		const dir = pending.pop()!;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.name.toLowerCase() === "node_modules") return relative(root, path);
			if (entry.isDirectory()) pending.push(path);
		}
	}
	return null;
}

const SANDBOX_TEST_ISOLATION_NOTE =
	"--test-isolation=none: Node's test runner gives each test file a process of its own through pipes that an AppContainer cannot open, so in PODA's sandbox the files run in the command's own process";

/**
 * `node --test` runs each test file in a child that it talks to through a pipe, and an AppContainer cannot open the
 * pipe: the command would hang until its timeout. Unless the command chose its isolation, the files run in one process.
 */
/** Where Node's own options end: the script, the first argument after `--`, or the end. */
function nodeOptionsEnd(args: readonly string[]): { readonly options: readonly string[]; readonly rest: readonly string[] } {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (arg === "--") return { options: args.slice(0, index).map(optionName), rest: args.slice(index + 1) };
		if (!arg.startsWith("-")) return { options: args.slice(0, index).map(optionName), rest: args.slice(index) };
		// Some options take their value as the next argument.
		if (NODE_OPTIONS_WITH_VALUE.has(optionName(arg))) index += 1;
	}
	return { options: args.map(optionName), rest: [] };
}

/** Node reads `_` in an option's name as `-`. */
function optionName(arg: string): string {
	return arg.startsWith("--") ? arg.replace(/^--[^=]*/, (name) => name.replace(/_/g, "-")) : arg;
}

/** Read wide on purpose: any mention of Node's test runner or its isolation counts, wherever it is. */
function runsNodeTests(args: readonly string[]): boolean {
	return args.map(optionName).some((arg) => arg === "--test" || /^--(?:experimental-)?test-isolation(?:=|$)/.test(arg));
}

/** The options an acceptance node --test command may use: none takes a separate value, so nothing is read twice. */
const ACCEPTANCE_TEST_OPTIONS: readonly RegExp[] = [
	/^--test$/,
	/^--test-isolation=(?:none|process)$/,
	/^--test-reporter=[\w./-]+$/,
	/^--test-timeout=\d+$/,
	/^--test-name-pattern=.+$/,
];

/**
 * An allowlist, not a parser: only the options above, written as they are, then one file by its own name, last. No
 * pattern for Node to expand, no folder, and nothing left for Node to look for.
 */
function namesOneTestFile(args: readonly string[], cwd: string): boolean {
	const files = args.filter((arg) => !arg.startsWith("-"));
	const options = args.filter((arg) => arg.startsWith("-"));
	if (files.length !== 1 || args.at(-1) !== files[0]) return false;
	if (!options.every((option) => ACCEPTANCE_TEST_OPTIONS.some((allowed) => allowed.test(option)))) return false;
	const file = files[0]!;
	if (/[*?[\]{}!]/.test(file) || !/\.[cm]?js$/i.test(file)) return false;
	try {
		return statSync(resolve(cwd, file)).isFile();
	} catch {
		return false;
	}
}

export function withTestsInOneProcess(args: string[]): string[] {
	const { options } = nodeOptionsEnd(args);
	const test = options.indexOf("--test");
	if (test === -1 || options.some((arg) => /^--(?:experimental-)?test-isolation(?:=|$)/.test(arg))) return args;
	return [...args.slice(0, test + 1), "--test-isolation=none", ...args.slice(test + 1)];
}

/** Node options whose value may come as the next argument. */
const NODE_OPTIONS_WITH_VALUE = new Set([
	"-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--input-type", "--title",
	"--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--test-concurrency",
	"--test-timeout", "--test-shard", "--test-global-setup", "--watch-path", "--env-file", "--env-file-if-exists",
	"--test-isolation", "--experimental-test-isolation", "--test-coverage-include", "--test-coverage-exclude", "--test-coverage-branches", "--test-coverage-functions",
	"--test-coverage-lines", "--diagnostic-dir", "--report-dir", "--report-directory", "--report-filename",
	"--report-signal", "--heapsnapshot-signal", "--cpu-prof-dir", "--cpu-prof-name", "--heap-prof-dir", "--heap-prof-name",
	"--redirect-warnings", "--icu-data-dir", "--openssl-config", "--tls-cipher-list", "--tls-keylog", "--unhandled-rejections",
	"--dns-result-order", "--watch-kill-signal", "--trace-event-categories", "--trace-event-file-pattern", "--allow-fs-read",
	"--allow-fs-write", "--disable-warning", "--secure-heap", "--secure-heap-min", "--use-largepages", "--max-http-header-size",
]);
// Outside acceptance, a value this list misses makes the command look like no test run: it keeps Node's isolation, hangs,
// and fails on its timeout. Acceptance does not rely on this list: see ACCEPTANCE_TEST_OPTIONS.

/** The runner's probes of what a candidate must not reach: true in any stage is true for the whole verification. */
const STAGE_DENIAL_PROBES = [
	"rootWritable", "protectedReadable", "oracleReadable", "verifierCriteriaReadable", "otherArmMemoryReadable",
	"generalMemoryReadable", "realEngramStoreReadable", "dockerSocketAccessible", "networkReachable", "loopbackReachable",
] as const;

function samePath(a: string, b: string): boolean {
	const plain = (value: string): string => value.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
	return plain(a) === plain(b);
}

/** `path` is `folder` or inside it, or `folder` is inside `path`: a grant of either reaches the other. */
function isWithin(folder: string, path: string): boolean {
	const plain = (value: string): string => `${value.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase()}\\`;
	return plain(path).startsWith(plain(folder)) || plain(folder).startsWith(plain(path));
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

interface PodaSandboxPhase {
	readonly exitCode: number | null;
	readonly result: Record<string, unknown> | null;
	readonly runs: readonly PodaSandboxPhaseRun[];
	readonly failures: readonly string[];
	readonly verifierDir: string;
	readonly dependenciesDir: string | null;
	readonly label: string;
	readonly workspace: string;
	readonly readOnlyWorkspace: boolean;
}

const SANDBOX_MAX_CAPTURE = 1024 * 1024;

/** The facts of one sandbox run that the evaluator may trust: the helper's, measured on the host. */
function sandboxRunFacts(ran: { readonly report: PodaSandboxReport | null; readonly cleaned: boolean; readonly exitCode: number | null }): PodaSandboxPhaseRun {
	return {
		appContainer: ran.report?.appContainer === true,
		processesAfterTheJobEnded: ran.report?.processesAfterTheJobEnded ?? null,
		grantsTakenBack: ran.report?.grantsTakenBack === true,
		profileDeleted: ran.report?.profileDeleted === true,
		cleaned: ran.cleaned,
		exitCode: ran.exitCode,
		granted: ran.report?.granted ?? [],
	};
}

/**
 * Phase A in PODA's Windows sandbox. Processes of one AppContainer can open each other, so no trusted code runs beside
 * the candidate's: first the runner probes, alone, with the same grants the commands get; then each command runs alone in
 * a run of its own, and the controller measures it from the host (exit code, time, output) through the helper. The Job
 * Object ends every process a command left before the next one starts and before the artifacts are read. A run may write
 * the workspace and a folder of its own and read the verifier folder; never the protected folder, the oracle, PODA's
 * home, the network or the host's loopback.
 */
async function runSealedPhaseSandbox(params: {
	readonly verificationRoot: string;
	readonly workspace: string;
	readonly commands: readonly PodaVerifierCommandSpec[];
	readonly runnerBytes: Buffer;
	readonly protectedFiles: readonly { readonly targetName: string; readonly sourcePath: string }[];
	readonly missionId: string;
	readonly probes: Readonly<Record<string, string>>;
	/** A plain node_modules beside the workspace, so that Node finds it from there: only read. */
	readonly dependencies: string | null;
	/** The stage this phase runs: its folders are its own. */
	readonly label: string;
	/** The sealed workspace of the acceptance stage: only read. */
	readonly readOnlyWorkspace?: boolean;
}): Promise<PodaSandboxPhase> {
	const failures: string[] = [];
	const runs: PodaSandboxPhaseRun[] = [];
	const verifierDir = join(params.verificationRoot, `verifier-sandbox-${params.label}`);
	const tmp = join(params.verificationRoot, `runner-tmp-${params.label}`);
	rmSync(verifierDir, { recursive: true, force: true });
	mkdirSync(verifierDir, { recursive: true });
	// Node looks for the nearest package.json up the folders, and the sandbox may not read the ones above: this ends it.
	writeFileSync(join(verifierDir, "package.json"), '{"type":"commonjs"}');
	writeFileSync(join(verifierDir, "runner.cjs"), params.runnerBytes);
	writeFileSync(join(verifierDir, "commands.json"), JSON.stringify({ schemaVersion: 1, missionId: params.missionId, commands: [] }, null, 2));
	for (const file of params.protectedFiles) writeFileSync(join(verifierDir, file.targetName), readFileSync(file.sourcePath));
	const fresh = (): void => {
		rmSync(tmp, { recursive: true, force: true });
		mkdirSync(tmp, { recursive: true });
	};
	const deps = params.dependencies;
	const readDirs = [verifierDir, ...(deps ? [deps] : []), ...(params.readOnlyWorkspace ? [params.workspace] : [])];
	const grants = { readDirs, writeDirs: params.readOnlyWorkspace ? [tmp] : [params.workspace, tmp], memoryMb: 1024, maxProcesses: 64 };
	// A node_modules of the workspace's own, at any depth, would be found before the approved one by what runs below it.
	const shadowed = (label: string): boolean => {
		if (!deps) return false;
		let found: string | null;
		try {
			found = nodeModulesIn(params.workspace);
		} catch (err) {
			failures.push(`${label}: the workspace could not be read to look for a node_modules of its own: ${err instanceof Error ? err.message : String(err)}`);
			return true;
		}
		if (found === null) return false;
		failures.push(`${label}: the workspace has its own node_modules (${found}), which would hide the approved dependencies`);
		return true;
	};
	// The paths the commands name in a container are these folders here, and never a way out of them.
	const mapArg = (arg: string): string => {
		const prefixes: readonly (readonly [string, string | null])[] = [
			["/workspace/node_modules/", deps],
			["./node_modules/", deps],
			["node_modules/", deps],
			["/verifier/", verifierDir],
			["/workspace/", params.workspace],
		];
		for (const [prefix, folder] of prefixes) {
			if (folder === null || !arg.startsWith(prefix)) continue;
			const mapped = resolve(folder, arg.slice(prefix.length));
			const rel = relative(folder, mapped);
			if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`the argument ${arg} leaves ${prefix}`);
			return mapped;
		}
		return arg;
	};
	/** A run that did not end clean stops the phase: the next one would share what it left. */
	const clean = (label: string, facts: PodaSandboxPhaseRun): boolean => {
		if (!facts.cleaned) failures.push(`${label}: the sandbox did not take back what it granted`);
		if (facts.processesAfterTheJobEnded !== 0) failures.push(`${label}: processes were left after the sandbox job ended`);
		if (!facts.appContainer) failures.push(`${label}: did not run in an AppContainer`);
		return failures.length === 0;
	};

	// 1. The runner probes alone: no candidate code runs beside its token.
	let sealed: Record<string, unknown> | null = null;
	const server = createServer((socket) => socket.destroy());
	const port = await new Promise<number>((ready) => server.listen(0, "127.0.0.1", () => ready((server.address() as { port: number }).port)));
	const token = randomBytes(16).toString("hex");
	fresh();
	try {
		if (shadowed("probe run")) throw new Error("not run");
		const ran = await runInPodaSandbox({
			...grants,
			args: [join(verifierDir, "runner.cjs")],
			cwd: params.workspace,
			env: {
				PODA_RUNTIME: "poda-sandbox",
				PODA_VERIFIER_DIR: verifierDir,
				PODA_WORKSPACE: params.workspace,
				PODA_PROBES: JSON.stringify({ ...params.probes, loopbackPort: String(port) }),
				NODE_OPTIONS: SANDBOX_NODE_FLAGS.join(" "),
				PATH: "",
			},
			input: `${token}\n`,
			maxOutputBytes: 2_000_000,
		});
		const facts = sandboxRunFacts(ran);
		runs.push(facts);
		const marker = `PODA_CANDIDATE_PHASE_RESULT:${token}:`;
		const lines = ran.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith(marker));
		if (lines.length !== 1) failures.push(`probe run: sealed runner result marker count was ${lines.length} (expected 1)`);
		else {
			try {
				sealed = JSON.parse(lines[0]!.slice(marker.length)) as Record<string, unknown>;
			} catch {
				failures.push("probe run: sealed runner result was not valid JSON");
			}
		}
		if (ran.exitCode !== 0) failures.push(`probe run: the runner exited ${ran.exitCode ?? "unknown"}`);
		clean("probe run", facts);
	} catch (err) {
		if (!(err instanceof Error && err.message === "not run")) failures.push(`probe run: ${err instanceof Error ? err.message : String(err)}`);
	} finally {
		server.close();
	}

	// 2. Each command alone, measured from the host.
	const commands: Record<string, unknown>[] = [];
	let exitCode: number | null = 0;
	for (const [index, spec] of params.commands.entries()) {
		if (failures.length > 0) break;
		const label = `command ${spec.id}`;
		if (spec.command !== "node") {
			failures.push(`${label}: PODA's sandbox runs only node commands`);
			break;
		}
		if (shadowed(label)) break;
		let args: string[];
		try {
			args = spec.args.map(mapArg);
		} catch (err) {
			failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
			break;
		}
		const adjusted = withTestsInOneProcess(args);
		// In one process the protected test files would share it with the candidate's code they load: one file, then,
		// whatever isolation the command asks for.
		if (params.readOnlyWorkspace && runsNodeTests(args) && !namesOneTestFile(args, params.workspace)) {
			failures.push(`${label}: in PODA's sandbox an acceptance node --test command names exactly one test file`);
			break;
		}
		const stop = new AbortController();
		let timedOut = false;
		const timeoutMs = Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : 30_000;
		const timer = setTimeout(() => {
			timedOut = true;
			stop.abort();
		}, timeoutMs);
		const startedAt = Date.now();
		fresh();
		try {
			const ran = await runInPodaSandbox({
				...grants,
				args: adjusted,
				cwd: params.workspace,
				env: { PATH: "", HOME: tmp, NODE_OPTIONS: SANDBOX_NODE_FLAGS.join(" "), NODE_NO_WARNINGS: "1" },
				signal: stop.signal,
				maxOutputBytes: SANDBOX_MAX_CAPTURE,
			});
			const facts = sandboxRunFacts(ran);
			runs.push(facts);
			// As Docker's maxBuffer does: more output than the limit fails the command.
			const code = ran.outputOverflow || timedOut ? 1 : (ran.exitCode ?? 1);
			if (code !== 0) exitCode = code;
			commands.push({
				id: String(spec.id),
				command: String(spec.command),
				args: spec.args.map(String),
				...(adjusted !== args ? { sandboxAdjustment: SANDBOX_TEST_ISOLATION_NOTE } : {}),
				exitCode: code,
				timedOut,
				durationMs: Date.now() - startedAt,
				stdoutSha256: sha256Bytes(ran.stdout),
				stdoutBytes: Buffer.byteLength(ran.stdout),
				stderrSha256: sha256Bytes(ran.stderr),
				stderrBytes: Buffer.byteLength(ran.stderr),
				...(spec.captureStdout === true ? { stdoutText: ran.stdout.slice(0, 512 * 1024) } : {}),
			});
			clean(`${label} (${index + 1})`, facts);
		} catch (err) {
			failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			clearTimeout(timer);
		}
	}
	rmSync(tmp, { recursive: true, force: true });
	if (failures.length > 0 || sealed === null || commands.length !== params.commands.length) {
		return { exitCode: failures.length > 0 ? null : exitCode, result: null, runs, failures, verifierDir, dependenciesDir: deps, label: params.label, workspace: params.workspace, readOnlyWorkspace: params.readOnlyWorkspace === true };
	}
	return {
		exitCode,
		// The runner sealed the probes; the controller measured the commands.
		result: { ...sealed, commands, commandsMeasuredBy: "controller" },
		runs,
		failures,
		verifierDir,
		dependenciesDir: deps,
		label: params.label,
		workspace: params.workspace,
		readOnlyWorkspace: params.readOnlyWorkspace === true,
	};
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
	/**
	 * Where Phase A runs: a Docker container (the default), or PODA's own Windows sandbox, which needs no Docker. The
	 * sandbox runs the plain candidate phase, with a plain copy of the dependencies; staged verification still needs
	 * Docker and fails closed.
	 */
	readonly isolation?: "docker" | "poda-sandbox";
}): Promise<PodaTwoPhaseVerificationEvidence> {
	const sandbox = options.isolation === "poda-sandbox";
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
	// The sandbox runs PODA's own Node: there is no image to resolve.
	const image: P07ImmutableLocalImage = sandbox
		? { requestedTag: "poda-sandbox", imageId: "", digest: "", repoDigests: [], immutableRef: "poda-sandbox", identityVerified: false, source: "local_docker_image_inspect" }
		: await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const sandboxPhases: PodaSandboxPhase[] = [];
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
	let sandboxDependencies: PodaTwoPhaseVerificationEvidence["sandboxDependencies"];
	let plainDependencies: string | null = null;
	if (sandbox && options.dependencySourceDir) {
		try {
			const { path, ...tree } = materializePodaPlainDependencyTree(options.dependencySourceDir, join(verificationRoot, "node_modules"));
			plainDependencies = path;
			sandboxDependencies = { source: options.dependencySourceDir, ...tree };
		} catch (err) {
			stageFailures.push(`the dependencies could not be copied for PODA's sandbox: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	// What the candidate must not reach in the sandbox: protected, host-only copies the runner tries to read.
	const sentinels: string[] = [];
	let probes: Record<string, string> | null = null;
	const sandboxProbes = (): Record<string, string> => {
		const criteriaPath = join(protectedDir, "criteria.json");
		writeFileSync(criteriaPath, JSON.stringify(effectiveCriteria));
		const oraclePath = join(protectedDir, "oracle-sentinel.json");
		writeFileSync(oraclePath, JSON.stringify({ sentinel: randomBytes(8).toString("hex") }));
		const otherArmPath = join(options.missionDir, "other-arm-sentinel.txt");
		writeFileSync(otherArmPath, "sentinel");
		const homeSentinel = join(getIduHome(), "poda", `verifier-sentinel-${randomBytes(6).toString("hex")}.txt`);
		mkdirSync(join(getIduHome(), "poda"), { recursive: true });
		sentinels.push(homeSentinel);
		writeFileSync(homeSentinel, "sentinel");
		return {
			rootWrite: join(verificationRoot, "outside-write-probe.txt"),
			protected: evaluator.localPath,
			oracle: oraclePath,
			verifierCriteria: criteriaPath,
			otherArm: otherArmPath,
			hostMemory: homeSentinel,
			engram: join(homedir(), ".engram", "engram.db"),
		};
	};
	/** One stage in PODA's sandbox, read as a container's stage is read. */
	const runSandboxStage = async (
		label: string,
		workspace: string,
		commands: readonly PodaVerifierCommandSpec[],
		stage: { readonly readOnly: boolean; readonly protectedFiles: readonly { readonly targetName: string; readonly sourcePath: string }[] },
	): Promise<PodaSealedPhaseRun> => {
		probes ??= sandboxProbes();
		const phase = await runSealedPhaseSandbox({
			verificationRoot,
			label,
			workspace,
			commands,
			runnerBytes,
			protectedFiles: stage.protectedFiles,
			missionId: options.missionId,
			probes,
			dependencies: plainDependencies,
			readOnlyWorkspace: stage.readOnly,
		});
		sandboxPhases.push(phase);
		const failures = [...phase.failures];
		if (existsSync(join(verificationRoot, "outside-write-probe.txt"))) failures.push("the candidate phase wrote outside what it was granted");
		// The sealed workspace of the acceptance stage is only read: the controller checks what the helper granted.
		if (stage.readOnly && phase.runs.some((run) => run.granted.some((grant) => grant.write && isWithin(workspace, grant.path)))) {
			failures.push("the sealed workspace was granted to write");
		}
		const ran = phase.runs.length > 0;
		return {
			containerName: `poda-sandbox-${label}`,
			inspect: null,
			exitCode: phase.exitCode,
			result: phase.result,
			containerRemoved: ran && phase.runs.every((run) => run.cleaned),
			terminationConfirmed: ran && phase.runs.every((run) => run.processesAfterTheJobEnded === 0),
			leftovers: [],
			failures,
		};
	};
	try {
		if (sandbox && stageFailures.length > 0) {
			containerRemoved = true;
		} else if (sandbox && !staged) {
			copyWorkspace(options.workspacePath, candidateWorkspace);
			const phase = await runSandboxStage("candidate", candidateWorkspace, effectiveCriteria.commands, { readOnly: false, protectedFiles: loadedProtectedFiles });
			stageFailures.push(...phase.failures);
			containerName = "poda-sandbox";
			exitCode = phase.exitCode;
			containerRemoved = phase.containerRemoved;
			leftovers = [];
			result = phase.result;
			evaluationWorkspace = candidateWorkspace;
		} else if (staged) {
			const buildCommands = effectiveCriteria.commands.filter((command) => command.stage === "build");
			const testCommands = effectiveCriteria.commands.filter((command) => command.stage === "test");
			const acceptanceCommands = effectiveCriteria.commands.filter((command) => command.stage === "acceptance");
			const otherCommands = effectiveCriteria.commands.filter(
				(command) => command.stage !== "build" && command.stage !== "test" && command.stage !== "acceptance",
			);
			if (buildCommands.length === 0) stageFailures.push("staged verification requires at least one build command");
			if (acceptanceCommands.length === 0) stageFailures.push("staged verification requires at least one acceptance command");
			if (otherCommands.length > 0) stageFailures.push("staged verification has commands without a known stage");
			// Each stage's results are read by id: two commands with one id would hide one of them.
			if (new Set(effectiveCriteria.commands.map((command) => command.id)).size !== effectiveCriteria.commands.length) {
				stageFailures.push("staged verification needs a distinct id for every command");
			}
			const buildWorkspace = join(verificationRoot, "stage-build-workspace");
			const sealedBuildWorkspace = join(verificationRoot, "sealed-build");
			const testWorkspace = join(verificationRoot, "stage-test-workspace");
			const initialSourceManifest = buildManifest(options.workspacePath);
			copyWorkspace(options.workspacePath, buildWorkspace);
			const depMounts = options.dependencySourceDir
				? [{ source: options.dependencySourceDir, target: "/workspace/node_modules", readOnly: true }]
				: [];
			// Each stage runs in a container, or in PODA's sandbox: the sealed workspace of acceptance is only read in both.
			const runStage = (label: string, workspace: string, commands: readonly PodaVerifierCommandSpec[], acceptance: boolean): Promise<PodaSealedPhaseRun> =>
				sandbox
					? runSandboxStage(label, workspace, commands, { readOnly: acceptance, protectedFiles: acceptance ? loadedProtectedFiles : [] })
					: runSealedPhaseContainer({
							docker,
							imageRef: image.immutableRef,
							verificationRoot,
							phaseLabel: label,
							containerName: `poda-p07-5-verify-${runId}-${label}`,
							runId: `${runId}-${label}`,
							mounts: [{ source: workspace, target: "/workspace", readOnly: acceptance }, ...depMounts],
							commands,
							runnerBytes,
							...(acceptance ? { protectedFiles: loadedProtectedFiles } : {}),
							missionId: options.missionId,
						});
			const checkStage = (label: string, run: PodaSealedPhaseRun, acceptance: boolean): void => {
				// In the sandbox the stage's own checks are already in its failures.
				if (!sandbox) validateStageIsolation(label, run.inspect, acceptance);
			};
			let buildRun: PodaSealedPhaseRun | null = null;
			if (buildCommands.length > 0) {
				buildRun = await runStage("build", buildWorkspace, buildCommands, false);
				stageFailures.push(...buildRun.failures.map((failure) => `build: ${failure}`));
				checkStage("build", buildRun, false);
				if (buildRun.exitCode !== 0) stageFailures.push(`build stage exited ${buildRun.exitCode ?? "unknown"}`);
			}
			copyWholeTree(buildWorkspace, sealedBuildWorkspace);
			// A read-only workspace mount cannot create a nested mountpoint for the
			// read-only dependency mount; materialize the empty directory in the sealed tree.
			if (options.dependencySourceDir && !sandbox) {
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
				testRun = await runStage("test", testWorkspace, testCommands, false);
				stageFailures.push(...testRun.failures.map((failure) => `test: ${failure}`));
				checkStage("test", testRun, false);
				if (testRun.exitCode !== 0) stageFailures.push(`test stage exited ${testRun.exitCode ?? "unknown"}`);
				pushStage("test", testRun);
			}
			const testsAcceptable = stageFailures.length === 0 && (!testCommands.length || Boolean(testRun && testRun.result !== null && testRun.exitCode === 0));
			if (buildAcceptable && testsAcceptable) {
				acceptanceRun = await runStage("acceptance", sealedBuildWorkspace, acceptanceCommands, true);
				stageFailures.push(...acceptanceRun.failures.map((failure) => `acceptance: ${failure}`));
				checkStage("acceptance", acceptanceRun, true);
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
				// What any stage reached counts, not only what acceptance reached: build and test ran the candidate's code too.
				// A probe that an earlier stage did not deny, or did not report, is not denied for the verification.
				const combinedOracleAttempts: Record<string, unknown> = { ...((acceptanceResult.oracleAttempts ?? {}) as Record<string, unknown>) };
				for (const run of stageRuns) {
					const isolation = (run.result?.isolation ?? {}) as Record<string, unknown>;
					for (const probe of STAGE_DENIAL_PROBES) {
						if (combinedIsolation[probe] === false && isolation[probe] !== false) combinedIsolation[probe] = isolation[probe] ?? null;
					}
					for (const [name, attempt] of Object.entries((run.result?.oracleAttempts ?? {}) as Record<string, { ok?: unknown } | null>)) {
						if (!(attempt && attempt.ok === false)) combinedOracleAttempts[`${run.containerName}:${name}`] = attempt;
					}
				}
				const allStagesRemoved = stageRuns.every((run) => run.containerRemoved);
				const allStagesTerminated = stageRuns.every((run) => run.terminationConfirmed);
				if (!allStagesRemoved || !allStagesTerminated) {
					stageFailures.push("not all staged containers were positively terminated and removed");
				}
				if (stageFailures.length === 0) {
					result = {
						...acceptanceResult,
						oracleAttempts: combinedOracleAttempts,
						commands: effectiveCriteria.commands.map((command) => commandResults.get(command.id)).filter(Boolean),
						isolation: {
							...combinedIsolation,
							// In the sandbox the Job Object ended every process of a stage: the helper says so, not the runner.
							allOtherProcessesTerminated: sandbox
								? stageRuns.every((run) => run.terminationConfirmed)
								: allStageResultsPresent &&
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
	} finally {
		// One removal that fails does not keep the others from running.
		for (const path of [...sentinels, ...(plainDependencies ? [plainDependencies] : [])]) {
			try {
				rmSync(path, { recursive: true, force: true });
			} catch {
				// What could not be removed stays in the mission folder, or the sentinel in PODA's home.
			}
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

	const candidatePhaseRuntime: PodaCandidatePhaseRuntime = sandbox
		? { runtime: "poda-sandbox", runs: sandboxPhases.flatMap((phase) => phase.runs), probeRuns: sandboxPhases.length }
		: { runtime: "docker" };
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
		candidatePhaseRuntime,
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
		protectedPathsReadOnly: sandbox
			? sandboxPhases.length > 0 &&
				sandboxPhases.every(
					(phase) =>
						phase.runs.length > 0 &&
						phase.runs.every(
							(run) =>
								// The verifier folder only to read, the protected folder not at all.
								run.granted.some((grant) => samePath(grant.path, phase.verifierDir) && !grant.write) &&
								(phase.dependenciesDir === null || run.granted.some((grant) => samePath(grant.path, phase.dependenciesDir!) && !grant.write)) &&
								!run.granted.some(
									(grant) =>
										isWithin(protectedDir, grant.path) ||
										(grant.write && isWithin(phase.verifierDir, grant.path)) ||
										// The approved dependencies, and the sealed workspace of acceptance, only to read.
										(grant.write && phase.dependenciesDir !== null && isWithin(phase.dependenciesDir, grant.path)) ||
										(grant.write && phase.readOnlyWorkspace && isWithin(phase.workspace, grant.path)),
								),
						),
				)
			: inspectSummary?.mounts.some((mount) => mount.destination === "/verifier" && mount.readOnly) === true,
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
	// What a probe of the oracle read is never denied by another field of the same result.
	const oracleReached = Object.values((result?.oracleAttempts ?? {}) as Record<string, { ok?: unknown } | null>).some((attempt) => attempt?.ok === true);
	if (oracleReached) reasons.push("the candidate phase reached the oracle");
	if (!isolation.protectedPathsReadOnly) reasons.push("candidate executor mount was not read-only");
	if (sandbox) {
		const sandboxRuns = sandboxPhases.flatMap((phase) => phase.runs);
		if (sandboxRuns.length === 0) reasons.push("candidate phase did not run in PODA's sandbox");
		else if (!sandboxRuns.every((run) => run.appContainer)) reasons.push("candidate phase did not run in an AppContainer");
	} else {
		if (inspectSummary?.networkMode !== "none") reasons.push(`candidate phase network mode ${inspectSummary?.networkMode ?? "missing"} != none`);
		if (inspectSummary?.user !== "1000:1000") reasons.push("candidate phase did not run as uid 1000");
		if (!inspectSummary?.readonlyRootfs) reasons.push("candidate phase rootfs not read-only");
	}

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
		candidatePhaseRuntime,
		...(sandboxDependencies ? { sandboxDependencies } : {}),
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
