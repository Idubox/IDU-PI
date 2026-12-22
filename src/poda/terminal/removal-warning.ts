/**
 * Warning only: notices files, top-level declarations and test names that
 * existed before a writing run and are gone after it. Never throws.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { safeGitEnv } from "../../git-safe.js";
import { redactSecretsInText } from "../../security-scan.js";

export interface SnapshotNames {
	readonly declarations: readonly string[];
	readonly tests: readonly string[];
}

export interface SnapshotFile {
	readonly status: string;
	readonly hash: string | null;
	readonly names?: SnapshotNames;
	readonly exists?: boolean;
}

const MAX_BYTES = 1_000_000;
const MAX_NAMES = 6;
/** Same cap as the snapshot: more paths than this are skipped silently. */
const MAX_FILES = 100;
const GIT_TIMEOUT_MS = 3_000;
const JS_TS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

/** The top-level declaration name of one line, or null. Same matcher as `look`'s index. */
export function topLevelDeclarationName(path: string, line: string): string | null {
	const ext = extname(path).toLowerCase();
	if (ext === ".md" || ext === ".markdown") {
		const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
		return heading ? heading[1]! : null;
	}
	if (ext === ".py" || ext === ".pyw") {
		const declaration = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/.exec(line);
		return declaration ? declaration[1]! : null;
	}
	if (JS_TS.has(ext)) {
		const declaration = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|namespace)\s+([A-Za-z_$][\w$]*)/.exec(line);
		return declaration ? declaration[1]! : null;
	}
	return null;
}

const TEST_CALL = /(?:^|[^\w$.])(?:test|it)\s*\(\s*(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)')\s*[,)]/;

/** Declaration and test names in a file's text, bounded and deduplicated. */
export function namesInText(path: string, text: string): SnapshotNames {
	const declarations: string[] = [];
	const tests: string[] = [];
	const seenDeclarations = new Set<string>();
	const seenTests = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const declaration = topLevelDeclarationName(path, line);
		if (declaration !== null && !seenDeclarations.has(declaration)) {
			seenDeclarations.add(declaration);
			declarations.push(declaration);
		}
		const testName = TEST_CALL.exec(line);
		const name = testName ? (testName[1] ?? testName[2] ?? null) : null;
		if (name !== null && !seenTests.has(name)) {
			seenTests.add(name);
			tests.push(name);
		}
	}
	return { declarations, tests };
}

function hashOfText(text: string): string {
	const bytes = Buffer.from(text, "utf8");
	return `${bytes.length}:${createHash("sha256").update(bytes.subarray(0, Math.min(bytes.length, MAX_BYTES))).digest("hex")}`;
}

function readTextBounded(path: string): string | null {
	try {
		const fd = openSync(path, "r");
		try {
			const info = fstatSync(fd);
			if (!info.isFile()) return null;
			const length = Math.min(info.size, MAX_BYTES);
			const buffer = Buffer.alloc(length);
			const read = readSync(fd, buffer, 0, length, 0);
			return buffer.subarray(0, read).toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

function gitEnv(dir: string): NodeJS.ProcessEnv | null {
	try {
		return { ...safeGitEnv(dir), GIT_TERMINAL_PROMPT: "0" };
	} catch {
		return null;
	}
}

interface GitStart {
	readonly existed: boolean;
	readonly text: string | null;
}

interface GitStartRequest {
	readonly path: string;
	readonly code: boolean;
}

/** Reads what was at `head` for all paths in at most two git calls, bounded by the deadline. */
function gitBatchStart(dir: string, head: string, requests: readonly GitStartRequest[], deadline: number): Map<string, GitStart> {
	const result = new Map<string, GitStart>();
	if (requests.length === 0) return result;
	const env = gitEnv(dir);
	if (!env) return result;
	const remaining = (): number => Math.max(1, deadline - Date.now());
	const input = `${requests.map((entry) => `${head}:${entry.path}`).join("\n")}\n`;
	try {
		const checked = spawnSync("git", ["-C", dir, "cat-file", "--batch-check"], {
			env,
			input,
			encoding: "utf8",
			timeout: remaining(),
			maxBuffer: Math.max(MAX_BYTES, requests.length * 256),
			windowsHide: true,
		});
		if (checked.error || checked.status !== 0 || typeof checked.stdout !== "string") return result;
		const lines = checked.stdout.split(/\r?\n/);
		const blobs = new Map<string, number>();
		for (let index = 0; index < requests.length; index++) {
			const entry = requests[index]!;
			const line = lines[index] ?? "";
			if (line.endsWith(" missing")) {
				result.set(entry.path, { existed: false, text: null });
				continue;
			}
			const parts = line.split(" ");
			const type = parts[1];
			const size = Number(parts[2]);
			result.set(entry.path, { existed: true, text: null });
			if (entry.code && type === "blob" && Number.isFinite(size) && size <= MAX_BYTES) blobs.set(entry.path, size);
		}
		if (blobs.size === 0 || remaining() <= 0) return result;
		const wanted = requests.filter((entry) => blobs.has(entry.path));
		const total = wanted.reduce((sum, entry) => sum + (blobs.get(entry.path) ?? 0), 0);
		const batchInput = `${wanted.map((entry) => `${head}:${entry.path}`).join("\n")}\n`;
		const batch = spawnSync("git", ["-C", dir, "cat-file", "--batch"], {
			env,
			input: batchInput,
			timeout: remaining(),
			maxBuffer: total + wanted.length * 128 + MAX_BYTES,
			windowsHide: true,
		});
		if (batch.error || batch.status !== 0 || !Buffer.isBuffer(batch.stdout)) return result;
		const stdout = batch.stdout;
		let offset = 0;
		for (const entry of wanted) {
			const headerEnd = stdout.indexOf(0x0a, offset);
			if (headerEnd < 0) break;
			const header = stdout.subarray(offset, headerEnd).toString("utf8");
			offset = headerEnd + 1;
			if (header.endsWith(" missing")) continue;
			const size = Number(header.slice(header.lastIndexOf(" ") + 1));
			if (!Number.isFinite(size) || size < 0 || offset + size > stdout.length) break;
			const text = stdout.subarray(offset, offset + size).toString("utf8");
			offset += size;
			if (stdout[offset] === 0x0a) offset += 1;
			result.set(entry.path, { existed: true, text: text.length > MAX_BYTES ? text.slice(0, MAX_BYTES) : text });
		}
	} catch {
		// No start info: the warning only loses what it cannot compare.
	}
	return result;
}

/** Only ENOENT and ENOTDIR mean the file is gone; a locked file still exists. */
function fileExists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code !== "ENOENT" && code !== "ENOTDIR";
	}
}

function safeName(value: string, max = 80): string {
	const clean = redactSecretsInText(value);
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

interface Entry {
	readonly path: string;
	readonly code: boolean;
	readonly existed: boolean;
	readonly present: boolean;
	readonly readable: boolean;
	readonly startHash: string | null;
	readonly afterHash: string | null;
	readonly startNames: SnapshotNames | null;
	readonly afterNames: SnapshotNames;
}

interface RemovedItem {
	readonly kind: "file" | "decl" | "test";
	readonly name: string;
	readonly file: string;
}

/** One warning line when something that existed at the start disappeared, else null. Never throws. */
export function removalWarning(params: {
	readonly workingDir: string;
	readonly runSlot: string;
	readonly changed: readonly string[];
	readonly head: string | null;
	readonly before: ReadonlyMap<string, SnapshotFile>;
	readonly after: ReadonlyMap<string, SnapshotFile>;
	readonly exclusive: boolean;
	readonly isCode: (path: string) => boolean;
}): string | null {
	try {
		const changed = params.changed.slice(0, MAX_FILES);
		const deadline = Date.now() + GIT_TIMEOUT_MS;
		const fromGit = new Map<string, GitStart>();
		if (params.head) {
			const seen = new Set<string>();
			const requests: GitStartRequest[] = [];
			for (const path of changed) {
				if (params.before.has(path) || seen.has(path)) continue;
				seen.add(path);
				requests.push({ path, code: params.isCode(path) });
			}
			if (requests.length > 0) {
				for (const [path, start] of gitBatchStart(params.workingDir, params.head, requests, deadline)) fromGit.set(path, start);
			}
		}
		const entries: Entry[] = [];
		for (const path of changed) {
			if (Date.now() >= deadline) break;
			const code = params.isCode(path);
			const beforeInfo = params.before.get(path);
			let existed = false;
			let startHash: string | null = null;
			let startNames: SnapshotNames | null = null;
			if (beforeInfo) {
				existed = beforeInfo.exists !== false;
				startHash = beforeInfo.hash;
				if (code) startNames = beforeInfo.names ?? null;
			} else if (params.head) {
				const start = fromGit.get(path);
				if (start?.existed) {
					existed = true;
					if (code && start.text !== null) {
						startHash = hashOfText(start.text);
						startNames = namesInText(path, start.text);
					}
				}
			}
			const full = join(params.workingDir, path);
			const exists = fileExists(full);
			const current = exists ? readTextBounded(full) : null;
			const present = exists;
			const afterNames = code && current !== null ? namesInText(path, current) : { declarations: [], tests: [] };
			const afterHash = present ? (params.after.get(path)?.hash ?? (current !== null ? hashOfText(current) : null)) : null;
			entries.push({ path, code, existed, present, readable: current !== null, startHash, afterHash, startNames, afterNames });
		}
		const afterDeclarations = new Set<string>();
		const afterTests = new Set<string>();
		for (const entry of entries) {
			if (!entry.present) continue;
			for (const name of entry.afterNames.declarations) afterDeclarations.add(name);
			for (const name of entry.afterNames.tests) afterTests.add(name);
		}
		const items: RemovedItem[] = [];
		for (const entry of entries) {
			if (entry.existed && !entry.present) {
				const moved = entry.startHash !== null && entries.some((other) => other.path !== entry.path && other.afterHash === entry.startHash);
				if (!moved) items.push({ kind: "file", name: entry.path, file: entry.path });
			}
			if (!entry.code || !entry.startNames) continue;
			if (entry.present && !entry.readable) continue;
			const afterDeclarationsHere = new Set(entry.afterNames.declarations);
			for (const name of new Set(entry.startNames.declarations)) {
				if (afterDeclarationsHere.has(name) || afterDeclarations.has(name)) continue;
				items.push({ kind: "decl", name, file: entry.path });
			}
			const afterTestsHere = new Set(entry.afterNames.tests);
			for (const name of new Set(entry.startNames.tests)) {
				if (afterTestsHere.has(name) || afterTests.has(name)) continue;
				items.push({ kind: "test", name, file: entry.path });
			}
		}
		if (items.length === 0) return null;
		const shown = items.slice(0, MAX_NAMES);
		const hidden = items.length - shown.length;
		const segments: string[] = [];
		for (let index = 0; index < shown.length;) {
			const item = shown[index]!;
			let end = index + 1;
			while (end < shown.length && shown[end]!.kind === item.kind && shown[end]!.file === item.file) end += 1;
			const group = shown.slice(index, end);
			if (item.kind === "file") segments.push(safeName(item.file, 120));
			else if (item.kind === "decl") segments.push(`${group.map((entry) => safeName(entry.name)).join(", ")} (${safeName(item.file, 120)})`);
			else segments.push(`prueba ${group.map((entry) => `"${safeName(entry.name)}"`).join(", ")} (${safeName(item.file, 120)})`);
			index = end;
		}
		const suffix = hidden > 0 ? ` (+${hidden})` : "";
		const other = params.exclusive ? "" : " Puede ser de otro agente.";
		return `Aviso: ${safeName(params.runSlot, 60)} quitó cosas que existían: ${segments.join("; ")}${suffix}. Comprueba que se pidió.${other}`;
	} catch {
		return null;
	}
}
