/**
 * Per-run temporary folders under `<IDU_HOME>/runtime/run-tmp/<runId>`.
 *
 * Cleanup never follows a link or junction: a link is removed, never its
 * destination. Only names that look like a real run id inside the exact
 * `run-tmp` folder are touched.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getIduHome } from "./config-defaults.js";
import { errorMessage } from "./errors.js";
import { isProcessAlive } from "./process-utils.js";

const RUN_ID_RE = /^IDU-\d{14}-[A-Za-z0-9_-]+$/;
export const STALE_RUN_TMP_MS = 3 * 24 * 60 * 60 * 1000;

export function runTmpRoot(home = getIduHome()): string {
	return join(home, "runtime", "run-tmp");
}

export function isRunTmpName(name: string): boolean {
	return RUN_ID_RE.test(name);
}

export function runTmpDirFor(runId: string, home = getIduHome()): string | null {
	if (!isRunTmpName(runId)) return null;
	const root = resolve(runTmpRoot(home));
	const candidate = resolve(root, runId);
	return dirname(candidate) === root && basename(candidate) === runId ? candidate : null;
}

/** Creates the exact folder of one run. Never throws. */
export function prepareRunTmp(runId: string, home = getIduHome()): { readonly dir: string | null; readonly error?: string } {
	const dir = runTmpDirFor(runId, home);
	if (!dir) return { dir: null, error: `not a run id: ${runId}` };
	try {
		mkdirSync(dirname(dir), { recursive: true });
		mkdirSync(dir);
		return { dir };
	} catch (err) {
		return { dir: null, error: errorMessage(err) };
	}
}

/** Removes one entry without following symlinks or junctions. */
export function removeNoFollow(path: string): boolean {
	let info;
	try {
		info = lstatSync(path);
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "ENOENT";
	}
	if (info.isSymbolicLink()) {
		try {
			unlinkSync(path);
			return true;
		} catch {
			try {
				rmdirSync(path);
				return true;
			} catch {
				return false;
			}
		}
	}
	if (info.isDirectory()) {
		let entries: string[];
		try {
			entries = readdirSync(path);
		} catch {
			return false;
		}
		for (const entry of entries) {
			if (!removeNoFollow(join(path, entry))) return false;
		}
		try {
			rmdirSync(path);
			return true;
		} catch {
			return false;
		}
	}
	try {
		unlinkSync(path);
		return true;
	} catch {
		return false;
	}
}

/** Removes only `<run-tmp>/<runId>`. Returns false when it could not be removed or the path is not a run id. */
export function cleanupRunTmp(runId: string, home = getIduHome()): boolean {
	const dir = runTmpDirFor(runId, home);
	if (!dir) return false;
	try {
		const rootInfo = lstatSync(dirname(dir));
		if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return false;
	} catch {
		return false;
	}
	return removeNoFollow(dir);
}

/** Whether the session registry still says this run is active. */
function runRecordActive(home: string, runId: string): boolean {
	try {
		const parsed = JSON.parse(readFileSync(join(home, "sessions", `${runId}.json`), "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const record = parsed as { status?: unknown; runnerPid?: unknown; pid?: unknown };
		if (record.status !== "running" && record.status !== "pending") return false;
		const pids = [record.runnerPid, record.pid].filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0);
		if (pids.length === 0) return true;
		return pids.some((pid) => isProcessAlive(pid));
	} catch {
		return false;
	}
}

/** Removes abandoned run folders older than `maxAgeMs` (3 days by default). Never follows links. */
export function sweepStaleRunTmp(options: { readonly home?: string; readonly nowMs?: number; readonly maxAgeMs?: number } = {}): number {
	const home = options.home ?? getIduHome();
	const root = resolve(runTmpRoot(home));
	let rootInfo;
	try {
		rootInfo = lstatSync(root);
	} catch {
		return 0;
	}
	if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return 0;
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch {
		return 0;
	}
	const nowMs = options.nowMs ?? Date.now();
	const maxAgeMs = options.maxAgeMs ?? STALE_RUN_TMP_MS;
	let removed = 0;
	for (const name of entries) {
		if (!isRunTmpName(name)) continue;
		const target = join(root, name);
		try {
			const info = lstatSync(target);
			if (nowMs - info.mtimeMs < maxAgeMs) continue;
		} catch {
			continue;
		}
		if (runRecordActive(home, name)) continue;
		if (removeNoFollow(target)) removed += 1;
	}
	return removed;
}

function normalizedPath(path: string): string {
	let full = resolve(path);
	try {
		full = realpathSync(full);
	} catch {
		// The path may not exist yet; lexical resolution is enough.
	}
	return process.platform === "win32" ? full.toLowerCase() : full;
}

/**
 * Real check: runs Git Bash with TEMP/TMP/TMPDIR pointing at `runTmpDir` and
 * asks `cygpath -w /tmp`. True only when Git Bash resolves /tmp to that folder.
 */
export function gitBashTmpMatches(runTmpDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (!runTmpDir || process.platform !== "win32") return false;
	const childEnv: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (!/^(temp|tmp|tmpdir)$/i.test(key)) childEnv[key] = value;
	}
	childEnv.TEMP = runTmpDir;
	childEnv.TMP = runTmpDir;
	childEnv.TMPDIR = runTmpDir;
	const candidates = [env.IDU_GIT_BASH, "bash", "C:/Program Files/Git/bin/bash.exe", "C:/Program Files/Git/usr/bin/bash.exe"].filter(
		(value): value is string => typeof value === "string" && value.trim() !== "",
	);
	for (const bash of candidates) {
		const result = spawnSync(bash, ["-c", "cygpath -w /tmp"], { env: childEnv, encoding: "utf8", timeout: 5_000, windowsHide: true });
		const out = (result.stdout ?? "").trim();
		if (result.status === 0 && out) return normalizedPath(out) === normalizedPath(runTmpDir);
	}
	return false;
}
