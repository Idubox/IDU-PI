/**
 * PODA's own isolation on Windows, in place of a Docker container: the program runs in an AppContainer with no
 * capability (no network, not even the host's loopback; only the folders it is given) inside a Job Object (memory, CPU
 * and process limits; every process it starts ends with it). The helper `poda-sandbox.exe`, built from
 * tools/poda-sandbox, does the Windows part; this module prepares a run, follows it and takes back what it granted.
 *
 * What a program inside it has to respect, measured with Node 26 on Windows 11:
 * - Node must be PODA's own copy: an installer's node.exe is not readable by an AppContainer.
 * - Paths are not resolved through their parents (`--preserve-symlinks`): the container may not read `C:\`.
 * - A child process takes files, not pipes, as its standard input and output: Node names its pipes where an
 *   AppContainer may not create them, and waits forever. `node --test` runs with `--test-isolation=none` for that, and
 *   sandbox-node.ts gives every Node of a run files in place of those pipes.
 * - Git for Windows' bash and its tools do not start (their runtime fails inside an AppContainer): an agent's shell is
 *   poda-sh, built from tools/poda-sh.
 * - A child process needs LOCALAPPDATA in its environment, or Windows refuses to start it.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getIduHome } from "../../config-defaults.js";

/** The flags every Node inside the sandbox needs: see the module's notes. */
export const SANDBOX_NODE_FLAGS = ["--preserve-symlinks", "--preserve-symlinks-main"] as const;

const HELPER_BUILT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "bin", "poda-sandbox.exe");
const SHELL_BUILT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "bin", "poda-sh.exe");

/** The helper, if this copy of PODA has one: built by `pnpm build` on Windows where Go is installed. */
export function podaSandboxHelper(): string | null {
	const configured = process.env.PODA_SANDBOX_HELPER;
	if (configured) return existsSync(configured) ? configured : null;
	return existsSync(HELPER_BUILT) ? HELPER_BUILT : null;
}

export function podaSandboxAvailable(): boolean {
	return process.platform === "win32" && podaSandboxHelper() !== null;
}

/** A whole mission needs both: the helper for every run, and poda-sh for Pi's shell. They are built together. */
export function podaMissionSandboxAvailable(): boolean {
	return podaSandboxAvailable() && podaSandboxShell() !== null;
}

/** poda-sh, the shell an agent gets in the sandbox, if this copy of PODA has one: built with the helper. */
export function podaSandboxShell(): string | null {
	const configured = process.env.PODA_SANDBOX_SHELL;
	if (configured) return existsSync(configured) ? configured : null;
	return existsSync(SHELL_BUILT) ? SHELL_BUILT : null;
}

function sandboxHome(iduHome: string): string {
	return join(iduHome, "poda", "sandbox");
}

/**
 * PODA's copy of the Node that runs it, in a folder of its own that each run is given to read. Copied once per
 * version; a copy of another size is replaced.
 */
export function prepareSandboxNode(iduHome: string = getIduHome()): string {
	const dir = join(sandboxHome(iduHome), "node", process.version);
	const target = join(dir, "node.exe");
	const size = statSync(process.execPath).size;
	if (existsSync(target) && statSync(target).size === size) return target;
	mkdirSync(dir, { recursive: true });
	const partial = `${target}.${process.pid}.partial`;
	copyFileSync(process.execPath, partial);
	renameSync(partial, target);
	return target;
}

/**
 * PODA's copy of poda-sh, in a folder of its own that a run is given to read, as its Node is: the run never reads the
 * folder PODA itself runs from. Copied again when it changes.
 */
export function prepareSandboxShell(iduHome: string = getIduHome()): string {
	const shell = podaSandboxShell();
	if (!shell) throw new Error("PODA's sandbox shell is missing: poda-sh.exe is built with the helper (pnpm build with Go installed).");
	const { size, mtimeMs } = statSync(shell);
	const dir = join(sandboxHome(iduHome), "shell", `${size}-${Math.trunc(mtimeMs)}`);
	const target = join(dir, "poda-sh.exe");
	if (existsSync(target) && statSync(target).size === size) return target;
	mkdirSync(dir, { recursive: true });
	const partial = `${target}.${process.pid}.partial`;
	copyFileSync(shell, partial);
	renameSync(partial, target);
	return target;
}

/** What the helper wrote about a run. */
export interface PodaSandboxReport {
	readonly name: string;
	readonly sid: string;
	readonly granted: readonly { readonly path: string; readonly write: boolean }[];
	readonly pid?: number;
	readonly appContainer: boolean;
	readonly exitCode?: number;
	readonly processesLeftWhenItEnded?: number;
	readonly processesAfterTheJobEnded?: number;
	readonly profileDeleted: boolean;
	readonly grantsTakenBack: boolean;
	readonly error?: string;
	readonly finishedAt?: number;
	/** What each pipe relay let through: connections from the run's job, and others it refused. */
	readonly pipes?: readonly { readonly name: string; readonly target: string; readonly accepted: number; readonly refused: number; readonly failed: number }[];
}

export interface PodaSandboxRun {
	/** Arguments for PODA's Node: a script and its arguments. The sandbox flags are added before them. */
	readonly args: readonly string[];
	readonly cwd: string;
	/**
	 * The program's environment. Of the host's, only SystemRoot and LOCALAPPDATA are added, which Windows needs to start
	 * it; inside, Windows points LOCALAPPDATA and TEMP at the container's own folder.
	 */
	readonly env?: Readonly<Record<string, string>>;
	readonly readDirs?: readonly string[];
	readonly writeDirs?: readonly string[];
	readonly memoryMb?: number;
	readonly cpuPercent?: number;
	readonly maxProcesses?: number;
	/**
	 * Pipes the program may open as `\\.\pipe\<name>`, each relayed to `target`, a pipe of the host. Only processes of
	 * the run reach it, and only through it: the program has no network and no loopback for it.
	 */
	readonly pipes?: readonly PodaSandboxPipe[];
	readonly input?: string;
	readonly signal?: AbortSignal;
	/**
	 * Called once the program runs inside its AppContainer, with the report the helper wrote then (its SID, its
	 * grants, its pid). Not called when it never started.
	 */
	readonly onStart?: (report: PodaSandboxReport) => void;
	/** Output kept, per stream. */
	readonly maxOutputBytes?: number;
	/** Each piece of the program's standard output as it comes, besides what is kept for the result. */
	readonly onStdout?: (chunk: Buffer) => void;
	readonly iduHome?: string;
}

export interface PodaSandboxPipe {
	/** `poda-` and up to 80 letters, digits or dashes. */
	readonly name: string;
	/**
	 * Where its connections go, fixed for the run:
	 * - a pipe of the host, `\\.\pipe\...`;
	 * - `container:<SID>/<name>`, the pipe `\\.\pipe\LOCAL\<name>` that another sandboxed run serves (the helper checks
	 *   that this run serves it);
	 * - `tcp:<host>:<port>`, dialed by the helper.
	 */
	readonly target: string;
}

export interface PodaSandboxResult {
	/** The program's exit code; null if it did not end on its own (stopped, or the helper failed). */
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly report: PodaSandboxReport | null;
	/** Everything granted was taken back and the AppContainer deleted. */
	readonly cleaned: boolean;
	/** The program wrote more than `maxOutputBytes` to one of its streams: only that much was kept. */
	readonly outputOverflow: boolean;
}

function readReport(path: string): PodaSandboxReport | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as PodaSandboxReport;
	} catch {
		return null;
	}
}

function runHelper(helper: string, args: readonly string[], options: { readonly input?: string; readonly signal?: AbortSignal; readonly maxOutputBytes: number; readonly onStdout?: (chunk: Buffer) => void }): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly overflow: boolean }> {
	return new Promise((finish, fail) => {
		const child = spawn(helper, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let outBytes = 0;
		let errBytes = 0;
		child.stdout.on("data", (chunk: Buffer) => {
			if (outBytes < options.maxOutputBytes) out.push(chunk.subarray(0, options.maxOutputBytes - outBytes));
			outBytes += chunk.length;
			try {
				options.onStdout?.(chunk);
			} catch {
				// A caller's error never stops the run's output from being read.
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (errBytes < options.maxOutputBytes) err.push(chunk.subarray(0, options.maxOutputBytes - errBytes));
			errBytes += chunk.length;
		});
		// Killing the helper closes its job: everything inside ends with it.
		const stop = (): void => void child.kill();
		if (options.signal?.aborted) stop();
		else options.signal?.addEventListener("abort", stop, { once: true });
		child.stdin.on("error", () => {});
		child.once("error", fail);
		child.once("close", (code) => {
			options.signal?.removeEventListener("abort", stop);
			finish({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), overflow: outBytes > options.maxOutputBytes || errBytes > options.maxOutputBytes });
		});
		child.stdin.end(options.input ?? "");
	});
}

/**
 * Takes back what a run left granted, from its report. The helper refuses while the run's own helper is alive: it
 * holds a lock beside the report until it ends.
 */
export async function cleanupPodaSandboxRun(reportPath: string): Promise<boolean> {
	const helper = podaSandboxHelper();
	if (!helper || !existsSync(reportPath)) return false;
	const result = await runHelper(helper, ["cleanup", reportPath], { maxOutputBytes: 16_384 });
	return result.code === 0;
}

/** Runs PODA's Node with `run.args` in the sandbox. Never leaves anything granted it could take back. */
export async function runInPodaSandbox(run: PodaSandboxRun): Promise<PodaSandboxResult> {
	const helper = podaSandboxHelper();
	if (process.platform !== "win32" || !helper) throw new Error("PODA's sandbox needs Windows and poda-sandbox.exe (pnpm build with Go installed).");
	const iduHome = run.iduHome ?? getIduHome();
	const node = prepareSandboxNode(iduHome);
	const name = `poda.${randomBytes(9).toString("hex")}`;
	const runDir = join(sandboxHome(iduHome), "runs", name);
	mkdirSync(runDir, { recursive: true });
	const specPath = join(runDir, "spec.json");
	const reportPath = join(runDir, "report.json");
	writeFileSync(
		specPath,
		JSON.stringify({
			name,
			command: node,
			args: [...SANDBOX_NODE_FLAGS, ...run.args],
			cwd: run.cwd,
			env: { ...run.env },
			readDirs: [dirname(node), ...(run.readDirs ?? [])],
			writeDirs: [...(run.writeDirs ?? [])],
			memoryMB: run.memoryMb ?? 1024,
			cpuPercent: run.cpuPercent ?? 0,
			maxProcesses: run.maxProcesses ?? 32,
			pipes: [...(run.pipes ?? [])],
			report: reportPath,
		}),
		{ mode: 0o600 },
	);
	// A caller whose onStart fails stops its run here, so a long service never outlives the error.
	const own = new AbortController();
	const signal = run.signal ? AbortSignal.any([run.signal, own.signal]) : own.signal;
	const helperRun = runHelper(helper, ["run", specPath], { ...(run.input !== undefined ? { input: run.input } : {}), signal, maxOutputBytes: run.maxOutputBytes ?? 32_000_000, ...(run.onStdout ? { onStdout: run.onStdout } : {}) });
	let startError: { readonly error: unknown } | undefined;
	if (run.onStart) {
		// The helper rewrites the report with the pid once the program is inside its AppContainer.
		let ended = false;
		void helperRun.then(
			() => (ended = true),
			() => (ended = true),
		);
		while (!ended) {
			const started = readReport(reportPath);
			if (started?.pid && started.appContainer && started.exitCode === undefined) {
				// A caller's error never leaves the run behind: the run is stopped, waited for and cleaned, then the error is thrown.
				try {
					run.onStart(started);
				} catch (error) {
					startError = { error };
					own.abort();
				}
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	}
	const result = await helperRun;
	let report = readReport(reportPath);
	// The helper writes the report before it grants anything: without one, nothing was granted (a folder it refused).
	// A report that is there but cannot be read says nothing: the run is kept for a later cleanup.
	let cleaned = report === null ? !existsSync(reportPath) && !existsSync(`${reportPath}.tmp`) : Boolean(report.grantsTakenBack && report.profileDeleted);
	// A helper that was stopped could not take back what it granted: its report says what.
	if (!cleaned && report) {
		cleaned = await cleanupPodaSandboxRun(reportPath);
		report = readReport(reportPath) ?? report;
	}
	if (cleaned) rmSync(runDir, { recursive: true, force: true });
	if (startError) throw startError.error;
	const ended = report?.exitCode !== undefined && !run.signal?.aborted;
	return { exitCode: ended ? (result.code ?? null) : null, stdout: result.stdout, stderr: result.stderr, report, cleaned, outputOverflow: result.overflow };
}

/**
 * Takes back what runs that never finished left granted: the AppContainers of a PODA that was killed. A run whose
 * helper is alive is left alone (its lock says so); reports newer than `olderThanMs` are not even looked at.
 */
export async function cleanupPodaSandboxLeftovers(options: { readonly iduHome?: string; readonly olderThanMs?: number } = {}): Promise<{ readonly found: number; readonly cleaned: number }> {
	const runs = join(sandboxHome(options.iduHome ?? getIduHome()), "runs");
	if (!existsSync(runs)) return { found: 0, cleaned: 0 };
	const limit = Date.now() - (options.olderThanMs ?? 6 * 60 * 60 * 1000);
	let found = 0;
	let cleaned = 0;
	for (const entry of readdirSync(runs)) {
		const dir = join(runs, entry);
		const report = join(dir, "report.json");
		if (!existsSync(report) || statSync(report).mtimeMs > limit) continue;
		found++;
		if (await cleanupPodaSandboxRun(report)) {
			cleaned++;
			rmSync(dir, { recursive: true, force: true });
		}
	}
	return { found, cleaned };
}
