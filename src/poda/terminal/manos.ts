/**
 * PODA terminal — the user's hands: direct edit, undo and approved tests by `idu_do`, with no agent.
 *
 * Off unless the screen says so for this turn through `PODA_DO_MANOS`. The project can neither turn it on nor store it:
 * permissions and test approvals live under `<IDU_HOME>/poda`. Every direct action is recorded as `direct`, never as a
 * delegation or an agent run.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { unwrapCmdExecutable } from "../../cmdline.js";
import { cleanupRunTmp, prepareRunTmp } from "../../run-tmp.js";
import { redactSecretsInText, scanFileContent } from "../../security-scan.js";
import type { PodaDelegationLedger } from "./delegations.js";
import { killChildTreeAsync } from "./process-kill.js";

export const MANOS_ENV = "PODA_DO_MANOS";
export const MANOS_MAX_EDIT_LINES = 200;
export const MANOS_MAX_EDITS_PER_TURN = 20;
export const MANOS_TEST_TIMEOUT_MS = 10 * 60 * 1000;
export const MANOS_TEST_MAX_CHARS = 6_000;
export const MANOS_ACTIONS: ReadonlySet<string> = new Set(["edit", "undo", "test"]);
const MAX_PATH_CHARS = 500;
const MAX_CAPTURE = 200_000;
const NO_PERMISSION = "Direct actions are off: the user can turn them on with /manos in PODA.";
const NO_AGENT = "An agent is writing right now: try the direct action when it finishes.";

export interface PodaDirectOptions {
	readonly workingDir: string;
	readonly parent?: string | null;
	readonly ledger?: PodaDelegationLedger;
	readonly busy?: Map<string, number>;
	readonly writing?: { count: number };
	readonly port?: { list(dir: string): readonly { readonly slot: string; readonly canWrite: boolean }[] };
	readonly manos?: boolean;
	readonly testTimeoutMs?: number;
	/** Test seam only: runs after the file was read and before it is checked again. */
	readonly beforeEditWrite?: (target: string) => void;
}

export interface ManosReply {
	readonly text: string;
	readonly isError: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
const fail = (text: string): ManosReply => ({ text, isError: true });
const okay = (text: string): ManosReply => ({ text, isError: false });
const keyOf = (workingDir: string): string => {
	let full = resolve(workingDir);
	try {
		full = realpathSync(full);
	} catch {
		// A folder that is not there is still its lexical path.
	}
	return process.platform === "win32" ? full.toLowerCase() : full;
};

export function manosEnabled(options: Pick<PodaDirectOptions, "manos">): boolean {
	return options.manos ?? process.env[MANOS_ENV] === "1";
}

function podaDir(home = getIduHome()): string {
	return join(home, "poda");
}

function atomicJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = join(dirname(path), `.${basename(path)}.${process.pid}-${randomBytes(5).toString("hex")}.tmp`);
	try {
		writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		renameSync(temp, path);
	} finally {
		try {
			rmSync(temp, { force: true });
		} catch {
			// Already renamed.
		}
	}
}

function readJsonFile(path: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** `/manos siempre`: saved by folder under `<IDU_HOME>/poda/manos.json`, never in the project. */
export function manosSavedPath(home = getIduHome()): string {
	return join(podaDir(home), "manos.json");
}

export function isManosSaved(workingDir: string, home = getIduHome()): boolean {
	const saved = readJsonFile(manosSavedPath(home));
	const folders = saved?.folders;
	if (!isRecord(folders)) return false;
	return folders[keyOf(workingDir)] === true;
}

export function setManosSaved(workingDir: string, enabled: boolean, home = getIduHome()): void {
	const path = manosSavedPath(home);
	const saved = readJsonFile(path);
	const folders: Record<string, true> = {};
	if (isRecord(saved?.folders)) for (const [key, value] of Object.entries(saved.folders)) if (value === true) folders[key] = true;
	if (enabled) folders[keyOf(workingDir)] = true;
	else delete folders[keyOf(workingDir)];
	atomicJson(path, { version: 1, folders });
}

export interface PackageScript {
	readonly name: string;
	readonly script: string;
}

export function readPackageScripts(workingDir: string): readonly PackageScript[] {
	const parsed = JSON.parse(readFileSync(join(workingDir, "package.json"), "utf8")) as unknown;
	if (!isRecord(parsed) || !isRecord(parsed.scripts)) return [];
	return Object.entries(parsed.scripts)
		.filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0].length > 0 && entry[0].length <= 200)
		.map(([name, script]) => ({ name, script }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function scriptFingerprint(script: string): string {
	return createHash("sha256").update(script).digest("hex");
}

export function pruebasSavedPath(home = getIduHome()): string {
	return join(podaDir(home), "pruebas.json");
}

function readPruebas(home = getIduHome()): Record<string, Record<string, string>> {
	const saved = readJsonFile(pruebasSavedPath(home));
	const folders = saved?.folders;
	const out: Record<string, Record<string, string>> = {};
	if (!isRecord(folders)) return out;
	for (const [folder, tests] of Object.entries(folders)) {
		if (!isRecord(tests)) continue;
		const clean: Record<string, string> = {};
		for (const [name, hash] of Object.entries(tests)) if (typeof hash === "string") clean[name] = hash;
		out[folder] = clean;
	}
	return out;
}

export function approvedTestNames(workingDir: string, home = getIduHome()): Readonly<Record<string, string>> {
	return readPruebas(home)[keyOf(workingDir)] ?? {};
}

export function isScriptApproved(workingDir: string, name: string, home = getIduHome()): boolean {
	try {
		const script = readPackageScripts(workingDir).find((entry) => entry.name === name)?.script;
		if (script === undefined) return false;
		return approvedTestNames(workingDir, home)[name] === scriptFingerprint(script);
	} catch {
		return false;
	}
}

/** `/pruebas`: approves the script as it is now, with the fingerprint of its text. */
export function approveTest(workingDir: string, name: string, home = getIduHome()): string {
	const script = readPackageScripts(workingDir).find((entry) => entry.name === name)?.script;
	if (script === undefined) throw new Error(`No existe el script "${name}" en package.json.`);
	const folders = readPruebas(home);
	const key = keyOf(workingDir);
	folders[key] = { ...(folders[key] ?? {}), [name]: scriptFingerprint(script) };
	atomicJson(pruebasSavedPath(home), { version: 1, folders });
	return script;
}

function inside(root: string, path: string): boolean {
	const from = relative(root, path);
	return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

/** A file path inside the project: links and junctions resolved, including those of the parent. */
export function containedPath(workingDir: string, file: string): string | null {
	if (file.length > MAX_PATH_CHARS || /[\x00-\x1f\x7f]/.test(file)) return null;
	const base = resolve(workingDir);
	const target = resolve(base, file);
	if (!inside(base, target)) return null;
	if (!existsSync(base)) return target;
	try {
		let existing = target;
		while (!existsSync(existing)) {
			const parent = dirname(existing);
			if (parent === existing) return null;
			existing = parent;
		}
		if (!inside(realpathSync(base), realpathSync(existing))) return null;
	} catch {
		return null;
	}
	return target;
}

const LOCKFILES: ReadonlySet<string> = new Set([
	"pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb",
	"cargo.lock", "poetry.lock", "pipfile.lock", "composer.lock", "gemfile.lock",
]);
const KEY_FILE = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|jks|keystore|crt|cer|der)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|auth\.json|keys\.json|credentials?(?:\.[a-z0-9]+)?|secrets?(?:\.[a-z0-9]+)?)$/i;

function forbiddenReason(workingDir: string, target: string): string | null {
	const rel = relative(resolve(workingDir), target).replace(/\\/g, "/");
	if (!rel || rel.startsWith("../") || isAbsolute(rel)) return "outside the project";
	const parts = rel.split("/").filter(Boolean);
	const lower = parts.map((part) => part.toLowerCase());
	const base = lower[lower.length - 1] ?? "";
	const has = (name: string): boolean => lower.includes(name);
	if (has(".git")) return ".git";
	if (has(".idu")) return ".idu";
	if (has("node_modules")) return "node_modules";
	if (has("dist")) return "dist";
	if (lower.some((part) => part.startsWith(".env"))) return ".env files";
	if (LOCKFILES.has(base)) return "lockfiles";
	if (has(".claude")) return ".claude";
	if (has(".husky")) return ".husky";
	if (lower.some((part) => part.startsWith(".mcp"))) return ".mcp*";
	if (lower.some((part, index) => part === ".github" && lower[index + 1] === "workflows")) return ".github/workflows";
	if (has("hooks") || /^hooks(?:\.[a-z0-9_-]+)?$/i.test(base)) return "hooks";
	if (lower.some((part) => [".ssh", ".gnupg", ".aws", ".kube"].includes(part))) return "keys or credentials";
	if (KEY_FILE.test(base)) return "keys or credentials";
	if (/\.(?:crt|cer|der)$/i.test(base)) return "keys or credentials";
	return null;
}

interface DirectEdit {
	readonly target: string;
	readonly rel: string;
	readonly before: Buffer | null;
	readonly after: Buffer;
}

interface DirectState {
	changes: number;
	readonly history: DirectEdit[];
}

const STATES = new WeakMap<object, DirectState>();

function stateOf(options: PodaDirectOptions): DirectState {
	let state = STATES.get(options);
	if (!state) {
		state = { changes: 0, history: [] };
		STATES.set(options, state);
	}
	return state;
}

function writerBusy(options: PodaDirectOptions): boolean {
	if ((options.writing?.count ?? 0) > 0) return true;
	const busy = options.busy;
	if (!busy || busy.size === 0) return false;
	let agents: readonly { readonly slot: string; readonly canWrite: boolean }[];
	try {
		agents = options.port?.list(options.workingDir) ?? [];
	} catch {
		return true;
	}
	return [...busy.entries()].some(([slot, count]) => count > 0 && agents.some((agent) => agent.slot === slot && agent.canWrite));
}

function recordDirect(
	options: PodaDirectOptions,
	fields: { readonly direct: "edit" | "undo" | "test"; readonly ok: boolean; readonly file?: string; readonly testName?: string; readonly durationMs?: number },
): void {
	try {
		options.ledger?.record({
			v: 1,
			at: new Date().toISOString(),
			kind: "direct",
			parent: options.parent ?? null,
			asked: fields.testName ?? "",
			slot: null,
			words: [],
			needHash: "",
			files: 0,
			labels: [],
			direct: fields.direct,
			ok: fields.ok,
			...(fields.file ? { file: fields.file, changed: [fields.file], wrote: true } : {}),
			...(fields.testName ? { testName: fields.testName } : {}),
			...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
		});
	} catch {
		// The record never decides an action.
	}
}

const tooManyLines = (text: string): number => {
	if (text === "") return 0;
	const lines = text.replace(/\r\n|\r/g, "\n").split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines.length;
};

const looksRedacted = (text: string): boolean =>
	redactSecretsInText(text) !== text || /\[REDACTED(?:_[A-Z_]+)?\]|[A-Za-z0-9]{4}\*{4}[A-Za-z0-9]{4}/.test(text);

const seemsSecret = (rel: string, text: string): boolean =>
	redactSecretsInText(text) !== text || scanFileContent(rel, text, { includeTests: true }).some((finding) => finding.category === "secret");

function lineDiff(rel: string, oldText: string, newText: string): string {
	const lines = (text: string): string[] => (text === "" ? [] : text.replace(/\r\n|\r/g, "\n").replace(/\n$/, "").split("\n"));
	const before = lines(oldText);
	const after = lines(newText);
	const shownBefore = before.slice(0, 20);
	const shownAfter = after.slice(0, 20);
	const cut = before.length - shownBefore.length + after.length - shownAfter.length;
	const body = [...shownBefore.map((line) => `-${redactSecretsInText(line)}`), ...shownAfter.map((line) => `+${redactSecretsInText(line)}`)];
	if (cut > 0) body.push(`… (${cut} more lines)`);
	return [`edited ${rel} (+${after.length} -${before.length})`, "@@", ...body].join("\n");
}

function detectEol(text: string): string {
	const crlf = (text.match(/\r\n/g) ?? []).length;
	const cr = (text.match(/\r(?!\n)/g) ?? []).length;
	const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
	if (crlf > 0 && crlf >= lf && crlf >= cr) return "\r\n";
	if (cr > lf && cr > 0) return "\r";
	return "\n";
}

const withEol = (text: string, eol: string): string => text.replace(/\r\n|\r|\n/g, eol);

function atomicWrite(target: string, data: Buffer): void {
	const dir = dirname(target);
	mkdirSync(dir, { recursive: true });
	const temp = join(dir, `.${basename(target)}.${process.pid}-${randomBytes(5).toString("hex")}.tmp`);
	try {
		writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
		renameSync(temp, target);
	} catch (err) {
		try {
			rmSync(temp, { force: true });
		} catch {
			// Nothing was written.
		}
		throw err;
	}
}

function editFields(input: Record<string, unknown>, edit: unknown): { file: string; old: string; new: string } | string {
	if (!isRecord(edit)) return "`edit` must be {file, old, new}.";
	const extra = Object.keys(edit).filter((key) => !["file", "old", "new"].includes(key) && !isEmpty(edit[key]));
	if (extra.length > 0) return `\`edit\` takes only file, old and new: ${extra.join(", ")} not expected.`;
	const { file, old, new: replacement } = edit;
	if (typeof file !== "string" || !file.trim() || file.length > MAX_PATH_CHARS || /[\x00-\x1f\x7f]/.test(file)) return "`edit.file` must be a path inside the project.";
	if (typeof old !== "string") return "`edit.old` must be a string.";
	if (typeof replacement !== "string") return "`edit.new` must be a string.";
	const allowed = ["action", "edit"];
	const notAllowed = Object.keys(input).filter((key) => !allowed.includes(key) && !isEmpty(input[key]));
	if (notAllowed.length > 0) return `\`edit\` takes only \`edit\`: ${notAllowed.join(", ")} not expected.`;
	return { file, old, new: replacement };
}

async function directEdit(input: Record<string, unknown>, options: PodaDirectOptions): Promise<ManosReply> {
	const fields = editFields(input, input.edit);
	if (typeof fields === "string") return fail(fields);
	const { file, old, new: replacement } = fields;
	if (writerBusy(options)) return fail(NO_AGENT);
	const target = containedPath(options.workingDir, file);
	if (!target) return fail("`edit.file` must be inside the folder of the project.");
	const forbidden = forbiddenReason(options.workingDir, target);
	if (forbidden) return fail(`Cannot edit ${file}: ${forbidden} paths are not allowed.`);
	if (looksRedacted(old)) return fail("`edit.old` contains redacted text: read the real text again with `look` before editing.");
	if (tooManyLines(old) > MANOS_MAX_EDIT_LINES || tooManyLines(replacement) > MANOS_MAX_EDIT_LINES) return fail(`An edit can change at most ${MANOS_MAX_EDIT_LINES} lines.`);
	const rel = relative(resolve(options.workingDir), target).replace(/\\/g, "/");
	if (seemsSecret(rel, replacement)) return fail("The new text looks like it contains a secret: not written.");
	const state = stateOf(options);
	if (state.changes >= MANOS_MAX_EDITS_PER_TURN) return fail(`This turn already made ${MANOS_MAX_EDITS_PER_TURN} direct edits (maximum).`);

	let beforeRaw: Buffer | null = null;
	let afterRaw: Buffer;
	let oldForDiff = "";
	if (old === "") {
		if (existsSync(target)) return fail(`${rel} already exists: use \`old\` text to edit it.`);
		const parent = dirname(target);
		mkdirSync(parent, { recursive: true });
		if (!containedPath(options.workingDir, relative(resolve(options.workingDir), parent))) return fail("The parent folder leaves the project.");
		options.beforeEditWrite?.(target);
		if (existsSync(target)) return fail(`${rel} changed while it was being edited: not written.`);
		afterRaw = Buffer.from(replacement, "utf8");
	} else {
		if (!existsSync(target)) return fail(`${rel} does not exist.`);
		let stat;
		try {
			stat = statSync(target);
		} catch {
			return fail(`${rel} could not be read.`);
		}
		if (!stat.isFile()) return fail(`${rel} is not a regular file.`);
		beforeRaw = readFileSync(target);
		const bom = beforeRaw.length >= 3 && beforeRaw[0] === 0xef && beforeRaw[1] === 0xbb && beforeRaw[2] === 0xbf ? Buffer.from([0xef, 0xbb, 0xbf]) : null;
		const body = beforeRaw.subarray(bom ? 3 : 0).toString("utf8");
		const eol = /[\r\n]/.test(body) ? detectEol(body) : /[\r\n]/.test(replacement) ? detectEol(replacement) : "\n";
		const oldText = withEol(old, eol);
		let at = body.indexOf(oldText);
		if (at < 0) return fail(`\`edit.old\` was not found in ${rel}.`);
		const next = body.indexOf(oldText, at + oldText.length);
		if (next >= 0) return fail(`\`edit.old\` appears more than once in ${rel}: include more context.`);
		const newBody = `${body.slice(0, at)}${withEol(replacement, eol)}${body.slice(at + oldText.length)}`;
		oldForDiff = old;
		afterRaw = Buffer.concat([...(bom ? [bom] : []), Buffer.from(newBody, "utf8")]);
		options.beforeEditWrite?.(target);
		let now: Buffer;
		try {
			now = readFileSync(target);
		} catch {
			return fail(`${rel} changed while it was being edited: not written.`);
		}
		if (!now.equals(beforeRaw)) return fail(`${rel} changed while it was being edited: read it again and repeat the edit.`);
	}

	try {
		atomicWrite(target, afterRaw);
	} catch (err) {
		return fail(`Could not write ${rel}: ${err instanceof Error ? err.message : String(err)}`);
	}
	state.changes += 1;
	state.history.push({ target, rel, before: beforeRaw, after: afterRaw });
	recordDirect(options, { direct: "edit", ok: true, file: rel });
	const warning = basename(rel).toLowerCase() === "package.json" ? "\nNote: package.json changed; /pruebas approvals of its scripts may need approving again." : "";
	return okay(`${lineDiff(rel, oldForDiff, replacement)}${warning}`);
}

function directUndo(options: PodaDirectOptions): ManosReply {
	const state = stateOf(options);
	const last = state.history[state.history.length - 1];
	if (!last) return fail("There is no direct edit of this turn to undo.");
	if (writerBusy(options)) return fail(NO_AGENT);
	const target = containedPath(options.workingDir, last.rel);
	if (!target) return fail(`${last.rel} is no longer inside the project: not undone.`);
	const forbidden = forbiddenReason(options.workingDir, target);
	if (forbidden) return fail(`Cannot undo ${last.rel}: ${forbidden} paths are not allowed.`);
	let current: Buffer;
	try {
		if (!existsSync(target)) return fail(`Cannot undo ${last.rel}: it is no longer there.`);
		current = readFileSync(target);
	} catch {
		return fail(`Cannot undo ${last.rel}: it could not be read.`);
	}
	if (!current.equals(last.after)) return fail(`Cannot undo ${last.rel}: it changed after the direct edit.`);
	try {
		if (last.before === null) unlinkSync(target);
		else atomicWrite(target, last.before);
	} catch (err) {
		return fail(`Could not undo ${last.rel}: ${err instanceof Error ? err.message : String(err)}`);
	}
	state.history.pop();
	recordDirect(options, { direct: "undo", ok: true, file: last.rel });
	return okay(`undid the direct edit of ${last.rel}${last.before === null ? " (file removed)" : ""}`);
}

function testCommand(workingDir: string, name: string): { readonly command: string; readonly args: string[] } | { readonly error: string } {
	const has = (file: string): boolean => existsSync(join(workingDir, file));
	const manager = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
	const args = ["run", name];
	if (manager === "npm") {
		const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
		if (existsSync(npmCli)) return { command: process.execPath, args: [npmCli, ...args] };
	}
	try {
		const resolved = unwrapCmdExecutable(manager, args);
		return { command: resolved.command, args: resolved.args };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

function pickOutput(text: string, failed: boolean): string {
	const clean = redactSecretsInText(text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""));
	const all = clean.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== "");
	const failures = failed ? all.filter((line) => /(?:error|fail|exception|assert|expected|received|not ok|timed? ?out|✗)/i.test(line)) : [];
	const chosen = (failures.length > 0 ? failures : all).slice(-40);
	return chosen.join("\n");
}

async function runApprovedTest(input: Record<string, unknown>, options: PodaDirectOptions, signal?: AbortSignal): Promise<ManosReply> {
	const extra = Object.keys(input).filter((key) => key !== "action" && key !== "run" && !isEmpty(input[key]));
	if (extra.length > 0) return fail(`\`test\` takes only \`run\`: ${extra.join(", ")} not expected.`);
	const name = typeof input.run === "string" ? input.run.trim() : "";
	if (!name) return fail("`test` needs `run`: the name of a user-approved script of package.json.");
	if (name.length > 200 || name.startsWith("-") || /[\x00-\x1f\x7f]/.test(name)) return fail("`run` must be a script name.");
	let scripts: readonly PackageScript[];
	try {
		scripts = readPackageScripts(options.workingDir);
	} catch {
		return fail("Could not read package.json in the project: no approved script can run.");
	}
	const script = scripts.find((entry) => entry.name === name);
	if (!script) return fail(`There is no script "${name}" in package.json.`);
	const approved = approvedTestNames(options.workingDir)[name];
	if (!approved) return fail(`Script "${name}" is not approved: the user can approve it with /pruebas in PODA.`);
	if (approved !== scriptFingerprint(script.script)) return fail(`Script "${name}" changed since it was approved: the user must approve it again with /pruebas in PODA.`);
	if (writerBusy(options)) return fail(NO_AGENT);
	const resolved = testCommand(options.workingDir, name);
	if ("error" in resolved) return fail(`Could not run script "${name}": ${resolved.error}`);

	const runId = `IDU-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-poda-test-${randomBytes(4).toString("hex")}`;
	const prepared = prepareRunTmp(runId);
	if (!prepared.dir) return fail(`Could not prepare the temporary folder for "${name}": ${prepared.error ?? "unknown error"}`);
	const timeoutMs = Math.max(1, options.testTimeoutMs ?? MANOS_TEST_TIMEOUT_MS);
	const startedAt = Date.now();
	let stdout = "";
	let stderr = "";
	const outcome = await new Promise<{ code: number | null; timedOut: boolean; aborted: boolean; error?: string }>((done) => {
		let settled = false;
		let timedOut = false;
		let aborted = false;
		let fallback: NodeJS.Timeout | null = null;
		let retry: NodeJS.Timeout | null = null;
		const finish = (result: { code: number | null; error?: string }): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (fallback) clearTimeout(fallback);
			if (retry) clearTimeout(retry);
			signal?.removeEventListener("abort", onAbort);
			done({ ...result, timedOut, aborted });
		};
		const child = spawn(resolved.command, resolved.args, {
			cwd: options.workingDir,
			env: { ...process.env, TEMP: prepared.dir!, TMP: prepared.dir!, TMPDIR: prepared.dir! },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			detached: process.platform !== "win32",
		});
		const append = (which: "out" | "err", chunk: Buffer | string): void => {
			const text = String(chunk);
			if (which === "out") stdout = (stdout + text).slice(-MAX_CAPTURE);
			else stderr = (stderr + text).slice(-MAX_CAPTURE);
		};
		const kill = (): void => {
			void killChildTreeAsync(child);
			retry = setTimeout(() => {
				if (!settled) void killChildTreeAsync(child);
			}, 1_000);
			retry.unref?.();
			fallback = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
				finish({ code: null, error: "process tree did not close after being stopped" });
			}, 4_000);
			fallback.unref?.();
		};
		const onAbort = (): void => {
			aborted = true;
			kill();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, timeoutMs);
		timer.unref?.();
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", (chunk: Buffer) => append("out", chunk));
		child.stderr?.on("data", (chunk: Buffer) => append("err", chunk));
		child.once("error", (err) => finish({ code: null, error: err.message }));
		child.once("close", (code) => finish({ code }));
	});
	cleanupRunTmp(runId);
	const durationMs = Date.now() - startedAt;
	const passed = !outcome.timedOut && !outcome.aborted && !outcome.error && outcome.code === 0;
	const status = outcome.timedOut ? "timed out" : outcome.aborted ? "cancelled" : passed ? "passed" : "failed";
	const seconds = (durationMs / 1000).toFixed(2);
	const detail = outcome.error ? ` · ${outcome.error}` : outcome.code !== null ? ` · exit ${outcome.code}` : "";
	const header = `test ${name}: ${status} · ${seconds} s (${durationMs} ms)${outcome.timedOut ? ` · limit ${Math.round(timeoutMs / 1000)} s, killed` : detail}`;
	const output = pickOutput(`${stdout}${stderr}`, !passed);
	const full = output ? `${header}\n${output}` : header;
	const text = full.length > MANOS_TEST_MAX_CHARS ? full.slice(0, MANOS_TEST_MAX_CHARS) : full;
	recordDirect(options, { direct: "test", ok: passed, testName: name, durationMs });
	return { text, isError: !passed };
}

export async function runManosAction(action: string, input: Record<string, unknown>, options: PodaDirectOptions, signal?: AbortSignal): Promise<ManosReply> {
	if (!manosEnabled(options)) return fail(NO_PERMISSION);
	if (action === "edit") return directEdit(input, options);
	if (action === "undo") {
		const extra = Object.keys(input).filter((key) => key !== "action" && !isEmpty(input[key]));
		if (extra.length > 0) return fail(`\`undo\` takes nothing else: ${extra.join(", ")} not expected.`);
		return directUndo(options);
	}
	if (action === "test") return runApprovedTest(input, options, signal);
	return fail("`action` must be edit, undo or test.");
}

