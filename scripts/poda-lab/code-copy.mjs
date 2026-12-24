// The code of one attempt, kept apart: exact bytes of every file that differs from the base, so it can be judged again.
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, readJson, writeJson } from "./common.mjs";
import { sha256Bytes } from "./freeze.mjs";

export const CODE_DIR = "codigo";

/** Paths, relative to the workspace, that git sees as different from the base commit (new ones too, ignored ones not). */
export function changedPaths(workspace) {
	const found = new Set();
	const records = git(["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall", "--no-renames"], workspace).split("\0");
	for (const record of records) if (record.length > 3) found.add(record.slice(3));
	return [...found].sort();
}

/** The bytes of a file of the workspace, or null when it is not there. */
export function bytesOf(workspace, path) {
	const full = join(workspace, path);
	return existsSync(full) && lstatSync(full).isFile() ? readFileSync(full) : null;
}

/** Saves the changed files of an attempt in `dest`. A copy that exists is never touched. */
export function saveCode(workspace, dest) {
	if (existsSync(join(dest, "manifest.json"))) return readJson(join(dest, "manifest.json"));
	mkdirSync(dest, { recursive: true });
	const files = [];
	for (const path of changedPaths(workspace)) {
		const data = bytesOf(workspace, path);
		files.push({ path, deleted: data === null, sha256: data === null ? null : sha256Bytes(data) });
		if (data === null) continue;
		const target = join(dest, "archivos", path);
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(join(workspace, path), target);
	}
	const manifest = { version: 1, base: git(["rev-parse", "HEAD"], workspace).trim(), files };
	writeJson(join(dest, "manifest.json"), manifest);
	return manifest;
}

/** The files of a saved attempt: path to bytes, or to null when the attempt deleted it. Throws if a copy was altered. */
export function readCode(dest) {
	const manifest = readJson(join(dest, "manifest.json"));
	if (!Array.isArray(manifest?.files)) throw new Error(`No hay una copia de código válida en ${dest}.`);
	const files = new Map();
	for (const entry of manifest.files) {
		if (entry.deleted) {
			files.set(entry.path, null);
			continue;
		}
		const data = readFileSync(join(dest, "archivos", entry.path));
		if (sha256Bytes(data) !== entry.sha256) throw new Error(`La copia de código ${dest} cambió: ${entry.path}.`);
		files.set(entry.path, data);
	}
	return files;
}

/** The bytes a file had before any assistant worked: from the task's base, or from the base commit if the setup wrote it. */
export function baseBytes(workspace, taskDir, path) {
	const inTask = join(taskDir, "base", path);
	if (existsSync(inTask) && lstatSync(inTask).isFile()) return readFileSync(inTask);
	try {
		if (!git(["ls-tree", "--name-only", "HEAD", "--", path], workspace).trim()) return null;
		return Buffer.from(git(["show", `HEAD:${path}`], workspace), "utf8");
	} catch {
		return null;
	}
}

/** Builds in `dest` a workspace with exactly the changes of `files` over the base. The original workspace is only read. */
export function materialize({ workspace, taskDir, files, dest }) {
	const changedNow = changedPaths(workspace);
	cpSync(workspace, dest, { recursive: true });
	const put = (path, data) => {
		const target = join(dest, path);
		if (data === null) return rmSync(target, { force: true });
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, data);
	};
	for (const path of changedNow) if (!files.has(path)) put(path, baseBytes(workspace, taskDir, path));
	for (const [path, data] of files) put(path, data);
}
