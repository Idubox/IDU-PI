// freeze: a disposable snapshot of what PODA learned, so every ARM B repetition starts from the same place.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { podaLearningDir } from "../../dist/src/poda/learning-dir.js";
import { fail, parseArgs, readJson, runsRoot, writeJson } from "./common.mjs";

export const FROZEN_LEARNING_NAME = "aprendizaje-inicial";

const TOP_FILES = ["delegations.jsonl", "delegations.jsonl.1", "armario.jsonl", "armario.jsonl.1"];
const COPY_DIRS = ["requests", join("terminal", "projects")];
const MEMORIA_FILE = "memoria.db";

export const sha256Bytes = (data) => createHash("sha256").update(data).digest("hex");
export const sha256File = (path) => sha256Bytes(readFileSync(path));

/** One hash over the frozen payload: each relative path and its sha256, sorted. */
export function learningHashOf(files) {
	const sorted = [...files].sort((a, b) => String(a.path).localeCompare(String(b.path)));
	return sha256Bytes(`${sorted.map((entry) => `${entry.path}\0${entry.sha256}\n`).join("")}`);
}

export function freezeDirOf({ series, runs }) {
	return join(runsRoot(runs), series, FROZEN_LEARNING_NAME);
}

function relativePosix(root, full) {
	return relative(root, full).split(sep).join("/");
}

function filesUnder(root, relDir) {
	const dir = join(root, relDir);
	const found = [];
	if (!existsSync(dir)) return found;
	let info;
	try {
		info = lstatSync(dir);
	} catch {
		return found;
	}
	if (!info.isDirectory() || info.isSymbolicLink()) return found;
	const walk = (current) => {
		for (const name of readdirSync(current).sort()) {
			const full = join(current, name);
			let entry;
			try {
				entry = lstatSync(full);
			} catch {
				continue;
			}
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) found.push(full);
		}
	};
	walk(dir);
	return found;
}

function copyRegular(src, dest) {
	mkdirSync(dirname(dest), { recursive: true });
	copyFileSync(src, dest);
}

/** Consistent snapshot of memoria.db, even while PODA has it open. The source is opened read-only. */
function snapshotMemoria(src, dest) {
	if (!existsSync(src)) return false;
	mkdirSync(dirname(dest), { recursive: true });
	const target = resolve(dest);
	if (existsSync(target)) rmSync(target, { force: true });
	const db = new DatabaseSync(resolve(src), { readOnly: true });
	try {
		try {
			db.exec("PRAGMA busy_timeout = 5000");
		} catch {
			// busy_timeout is best effort; VACUUM INTO still takes a consistent read snapshot.
		}
		db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
	} finally {
		db.close();
	}
	return true;
}

/**
 * Copies the learning of `srcDir` into `destDir`. Missing files are fine. `memoria.db` is copied with VACUUM INTO
 * from a read-only connection; the source is never changed. When `manifest` is true, writes manifest.json.
 */
export function copyLearningSnapshot(srcDir, destDir, { manifest = false } = {}) {
	const source = resolve(srcDir);
	const dest = resolve(destDir);
	mkdirSync(dest, { recursive: true });
	const files = [];
	const record = (rel, fullDest, sourcePath) => {
		const info = statSync(fullDest);
		files.push({ path: rel, bytes: info.size, sha256: sha256File(fullDest), source: sourcePath });
	};
	for (const name of TOP_FILES) {
		const src = join(source, name);
		if (!existsSync(src)) continue;
		let info;
		try {
			info = lstatSync(src);
		} catch {
			continue;
		}
		if (!info.isFile() || info.isSymbolicLink()) continue;
		const dst = join(dest, name);
		copyRegular(src, dst);
		record(name, dst, src);
	}
	for (const relDir of COPY_DIRS) {
		for (const src of filesUnder(source, relDir)) {
			const rel = relativePosix(source, src);
			const dst = join(dest, rel);
			copyRegular(src, dst);
			record(rel, dst, src);
		}
	}
	const memoriaSrc = join(source, MEMORIA_FILE);
	if (existsSync(memoriaSrc)) {
		const dst = join(dest, MEMORIA_FILE);
		snapshotMemoria(memoriaSrc, dst);
		if (existsSync(dst)) record(MEMORIA_FILE, dst, memoriaSrc);
	}
	const date = new Date().toISOString();
	const sorted = files
		.sort((a, b) => a.path.localeCompare(b.path))
		.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256, date }));
	const result = { version: 1, date, files: sorted, hash: learningHashOf(sorted) };
	if (manifest) writeJson(join(dest, "manifest.json"), result);
	return result;
}

export function readFreezeManifest(freezeDir) {
	const manifest = readJson(join(freezeDir, "manifest.json"));
	if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.files)) return null;
	return manifest;
}

export function frozenLearningHash(freezeDir) {
	const manifest = readFreezeManifest(freezeDir);
	if (!manifest) return null;
	if (typeof manifest.hash === "string" && manifest.hash) return manifest.hash;
	return learningHashOf(manifest.files.filter((entry) => entry && typeof entry.path === "string" && typeof entry.sha256 === "string"));
}

/**
 * Verifies every hash of a frozen learning. Throws with a clear message when something is missing, altered or extra.
 * Returns { manifest, hash }.
 */
export function verifyFreeze(freezeDir) {
	const manifest = readFreezeManifest(freezeDir);
	if (!manifest) throw new Error(`No existe un congelado válido en ${freezeDir} (falta manifest.json).`);
	const expectedPaths = new Set();
	for (const entry of manifest.files) {
		if (!entry || typeof entry.path !== "string" || typeof entry.sha256 !== "string" || typeof entry.bytes !== "number") {
			throw new Error(`El congelado ${freezeDir} tiene manifest.json dañado.`);
		}
		const full = resolve(freezeDir, entry.path);
		const rel = relative(resolve(freezeDir), full);
		if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) throw new Error(`El congelado ${freezeDir} tiene una ruta fuera de lugar: ${entry.path}`);
		expectedPaths.add(relativePosix(resolve(freezeDir), full));
		if (!existsSync(full) || !lstatSync(full).isFile()) throw new Error(`El congelado está incompleto: falta ${entry.path} en ${freezeDir}.`);
		const bytes = statSync(full).size;
		const sha = sha256File(full);
		if (bytes !== entry.bytes || sha !== entry.sha256) {
			throw new Error(`El congelado cambió: ${entry.path} no coincide con manifest.json (sha256 ${sha} ≠ ${entry.sha256}).`);
		}
	}
	const expectedHash = learningHashOf(manifest.files);
	if (typeof manifest.hash === "string" && manifest.hash !== expectedHash) {
		throw new Error(`El congelado cambió: el hash de manifest.json no coincide con sus archivos (${expectedHash}).`);
	}
	const onDisk = filesUnder(freezeDir, ".").map((src) => relativePosix(resolve(freezeDir), src));
	const extras = onDisk.filter((rel) => rel !== "manifest.json" && !expectedPaths.has(rel));
	if (extras.length > 0) throw new Error(`El congelado tiene archivos que no están en manifest.json: ${extras.join(", ")}.`);
	return { manifest, hash: manifest.hash && typeof manifest.hash === "string" ? manifest.hash : expectedHash };
}

/** Copies the payload described by a verified freeze into a fresh folder (exact bytes, no manifest.json). */
export function copyFrozenLearning(freezeDir, destDir) {
	const { manifest } = verifyFreeze(freezeDir);
	const dest = resolve(destDir);
	if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
	mkdirSync(dest, { recursive: true });
	for (const entry of manifest.files) {
		const src = resolve(freezeDir, entry.path);
		const dst = join(dest, entry.path);
		copyRegular(src, dst);
		const bytes = statSync(dst).size;
		const sha = sha256File(dst);
		if (bytes !== entry.bytes || sha !== entry.sha256) throw new Error(`No pude copiar fielmente ${entry.path} al aprendizaje de la corrida.`);
	}
	return { manifest, hash: manifest.hash };
}

export async function freezeCommand(argv) {
	const args = parseArgs(argv, { values: ["series", "runs"] });
	if (!args.series || !/^[A-Za-z0-9._-]+$/.test(args.series)) fail("freeze necesita --series <name>");
	const dest = freezeDirOf({ series: args.series, runs: args.runs });
	if (existsSync(dest)) fail(`Ya existe el aprendizaje congelado ${dest}: no lo toco.`);
	const source = podaLearningDir();
	const manifest = copyLearningSnapshot(source, dest, { manifest: true });
	process.stdout.write(`aprendizaje congelado: ${dest}\n`);
	process.stdout.write(`origen: ${source}\narchivos: ${manifest.files.length}\nhash: ${manifest.hash}\n`);
}
