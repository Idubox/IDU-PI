/**
 * PODA predicts what a request will need, without a model: the files of the project that the need names, mentions,
 * matches in its content or that earlier delegations about the same words changed. Bounded and never throws: when git
 * or time is missing, it gives what it has.
 */
import { execFile } from "node:child_process";
import { extname, join } from "node:path";
import { safeGitEnv } from "../../git-safe.js";
import { redactSecretsInText } from "../../security-scan.js";
import { needWords } from "./armario.js";
import { wordHashes, type PodaDelegationRecord } from "./delegations.js";
import { forbiddenReason } from "./manos.js";

/** How long the whole prediction may take. */
export const PREDICT_BOUND_MS = 1_500;
const MAX_CANDIDATES = 10_000;
const MAX_TERMS = 32;
const MAX_GREP_TERMS = 12;
const MAX_RESULTS = 30;
const MAX_TERM_CHARS = 120;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_LOG_COMMITS = 400;

export interface PredictedFile {
	readonly path: string;
	readonly line: number;
	readonly reason: string;
	readonly score: number;
	/** Strong enough to hand to an agent without `files`: named, declared or several agreeing signals. */
	readonly strong: boolean;
}

export interface GitRun {
	readonly ok: boolean;
	readonly stdout: string;
}

export type GitRunner = (dir: string, args: readonly string[], timeoutMs: number, maxBuffer: number, signal?: AbortSignal) => Promise<GitRun>;

export interface PredictFilesOptions {
	readonly workingDir: string;
	readonly need: string;
	/** Earlier delegations, to resolve a need in one language to files worked on before. */
	readonly history?: readonly PodaDelegationRecord[];
	readonly limit?: number;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	/** Only history before this ref is visible (for evaluation); defaults to HEAD. */
	readonly historyRef?: string;
	/** Seam for tests: runs git; defaults to `git -C dir ...` with a safe environment. */
	readonly runGit?: GitRunner;
}

function realGit(dir: string, env: NodeJS.ProcessEnv, args: readonly string[], timeoutMs: number, maxBuffer: number, signal?: AbortSignal): Promise<GitRun> {
	return new Promise((resolve) => {
		if (timeoutMs <= 0 || signal?.aborted) return resolve({ ok: false, stdout: "" });
		try {
			execFile(
				"git",
				["-C", dir, ...args],
				{ env, encoding: "utf8", timeout: timeoutMs, maxBuffer, windowsHide: true, shell: false, ...(signal ? { signal } : {}) },
				(error, stdout) => resolve({ ok: !error, stdout: typeof stdout === "string" ? stdout : "" }),
			);
		} catch {
			resolve({ ok: false, stdout: "" });
		}
	});
}

/** A runner can respect `timeoutMs` or ignore it; the deadline always wins here. */
function askGit(runner: GitRunner, dir: string, args: readonly string[], deadline: number, signal?: AbortSignal): Promise<GitRun> {
	const ms = deadline - Date.now();
	if (ms <= 0 || signal?.aborted) return Promise.resolve({ ok: false, stdout: "" });
	return new Promise((resolve) => {
		let settled = false;
		const finish = (run: GitRun): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(run);
		};
		const timer = setTimeout(() => finish({ ok: false, stdout: "" }), ms);
		let pending: Promise<GitRun>;
		try {
			pending = Promise.resolve(runner(dir, args, ms, GIT_MAX_BUFFER, signal));
		} catch {
			finish({ ok: false, stdout: "" });
			return;
		}
		pending.then(finish, () => finish({ ok: false, stdout: "" }));
	});
}

const trimToken = (raw: string): string => raw.replace(/^[.\-]+|[.,;:!?]+$/g, "");
const splitWords = (value: string): string[] =>
	value
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean);

/** Original identifiers and their parts that `needWords` kept (so no secret gets in), plus the plain words. */
function needTerms(need: string, words: readonly string[]): { readonly lower: string; readonly display: string }[] {
	const wordSet = new Set(words);
	const terms = new Map<string, string>();
	const add = (display: string): void => {
		const clean = trimToken(display);
		if (clean.length < 2 || clean.length > MAX_TERM_CHARS || terms.size >= MAX_TERMS) return;
		if (/[\x00-\x1f\x7f]/.test(clean)) return;
		const lower = clean.toLowerCase();
		const previous = terms.get(lower);
		// The identifier keeps its original form when the plain word had lost its case.
		if (previous === undefined || (previous === lower && clean !== lower)) terms.set(lower, redactSecretsInText(clean));
	};
	for (const word of words) add(word);
	for (const match of need.match(/[A-Za-z0-9_][A-Za-z0-9_.\/\\-]*/g) ?? []) {
		const raw = trimToken(match);
		if (!raw || raw.length > MAX_TERM_CHARS) continue;
		if (raw.includes("/") || raw.includes("\\")) {
			const parts = raw.split(/[\\/]/).filter(Boolean);
			const meaningful = parts.filter((part) => part.length >= 3);
			if (meaningful.length === 0 || meaningful.some((part) => !wordSet.has(part.toLowerCase()))) continue;
			add(raw.replace(/\\/g, "/"));
			for (const part of parts) {
				add(part);
				for (const piece of splitWords(part)) if (piece.length >= 3) add(piece);
			}
			continue;
		}
		const lower = raw.toLowerCase();
		if (!wordSet.has(lower)) continue;
		add(raw);
		for (const piece of splitWords(raw)) if (piece.length >= 3) add(piece);
	}
	return [...terms].map(([lower, display]) => ({ lower, display }));
}

function needTokens(need: string): string[] {
	const tokens = new Set<string>();
	for (const raw of need.match(/[A-Za-z0-9_][A-Za-z0-9_.\/\\-]*/g) ?? []) {
		const token = trimToken(raw).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
		if (token.length >= 3) tokens.add(token);
	}
	return [...tokens];
}

function isTestFile(path: string): boolean {
	return /(^|\/)(?:tests?|__tests__|spec)\//i.test(path) || /\.(?:test|spec)\.[^/]+$/i.test(path) || /_test\.[^/]+$/i.test(path);
}

const CODE_EXTENSIONS = new Set([
	".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".pyw", ".go", ".rs",
	".java", ".kt", ".kts", ".scala", ".cs", ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh",
	".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ".rb", ".php", ".swift", ".dart",
	".lua", ".r", ".sql", ".vue", ".svelte", ".astro", ".groovy", ".pl", ".ex", ".exs", ".erl",
	".clj", ".fs", ".fsx", ".vb", ".asm", ".s", ".sol", ".zig", ".nim", ".d", ".m", ".mm",
]);

function isCodePath(path: string): boolean {
	return CODE_EXTENSIONS.has(extname(path).toLowerCase());
}

function isDocsFile(path: string): boolean {
	const lower = path.toLowerCase();
	if (/(^|\/)(?:docs?|documentation)\//.test(lower)) return true;
	if (/\.(?:md|mdx|txt|rst|adoc|html?|css|scss|less|svg|pdf)$/.test(lower)) return true;
	return /(^|\/)(?:readme|changelog|license|contributing|authors)(?:\.|$)/.test(lower);
}

function isScriptFile(path: string): boolean {
	const lower = path.toLowerCase();
	if (/(^|\/)(?:scripts?|bench|benchmarks?|examples?|demos?|samples?|tools?)\//.test(lower)) return true;
	return /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd)$/.test(lower);
}

function aboutTests(need: string, words: readonly string[]): boolean {
	return (
		/\b(?:tests?|testing|specs?|pruebas?|unitari[oa]s?|e2e|vitest|jest|mocha)\b/i.test(need) ||
		words.some((word) => /^(?:test|tests|pruebas?|specs?|testing|vitest|jest|mocha|e2e|unit)$/.test(word))
	);
}

function aboutDocs(need: string, words: readonly string[]): boolean {
	return (
		/\b(?:docs?|documentation|documentaci[oó]n|documenta\w*|readme|gu[ií]a|guia|runbook|manual|informe|reports?|changelog|markdown|html?|web|p[aá]ginas?|paginas?)\b/i.test(need) ||
		words.some((word) => /^(?:docs?|readme|runbooks?|manual|informe|report|reports|changelog|html|markdown|guia|documentacion)$/.test(word))
	);
}

/** Request scaffolding: it appears everywhere and says little about which file to open. */
const GENERIC_WORDS = new Set(
	(
		"add fix show make use using update change read write keep give run let get set put take find check new old more less all some only also " +
		"into from this that have has not but can its our out per via when where what how why then than they them their there here just now still " +
		"even most much many other same such very well over under after before between through without within across around about again once each " +
		"both either neither does did will with the and for are was were you your"
	).split(" "),
);
const GENERIC_SPANISH = new Set(
	(
		"arregla arreglar arreglo cambia cambiar cambio revisa revisar mira mirar ver haz hacer anade anadir agrega agregar quita quitar pon poner " +
		"usa usar muestra mostrar nueva nuevo viejo vieja todos todas solo sola tambien ahora despues antes cuando donde desde hasta sobre entre " +
		"para como pero sus los las del una uno unos unas que con sin por este esta esto otro otra"
	).split(" "),
);

/** A very small general Spanish-English table of technical words (never names of this project). */
const TRANSLATIONS = new Map<string, readonly string[]>([
	["cuota", ["quota"]],
	["quota", ["cuota"]],
	["palabra", ["word"]],
	["word", ["palabra"]],
	["corte", ["wrap"]],
	["wrap", ["corte"]],
	["archivo", ["file"]],
	["fichero", ["file"]],
	["file", ["archivo", "fichero"]],
	["carpeta", ["folder"]],
	["folder", ["carpeta"]],
	["pantalla", ["screen"]],
	["screen", ["pantalla"]],
	["ventana", ["window"]],
	["window", ["ventana"]],
	["usuario", ["user"]],
	["user", ["usuario"]],
	["servidor", ["server"]],
	["server", ["servidor"]],
	["prueba", ["test"]],
	["test", ["prueba"]],
	["fila", ["row"]],
	["row", ["fila"]],
	["columna", ["column"]],
	["column", ["columna"]],
]);

/** Simple plural/gender forms: only the ones that are safe and common in Spanish and English. */
function wordForms(word: string): string[] {
	const forms = new Set<string>([word]);
	const add = (value: string): void => {
		if (value.length >= 3) forms.add(value);
	};
	if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) {
		add(word.slice(0, -1));
		if (word.length > 5 && word.endsWith("es")) {
			const withoutEs = word.slice(0, -2);
			// servidores -> servidor, paneles -> panel, ciudades -> ciudad; not files -> fil or titles -> titl.
			if (/(?:or|el|al|ar|er|ir|ad|id|ud|on|an|in|es)$/.test(withoutEs)) add(withoutEs);
		}
	}
	for (const form of [...forms]) {
		if (/[^aeiou]$/.test(form)) {
			add(`${form}es`);
			add(`${form}s`);
		} else if (/[aeiou]$/.test(form)) {
			add(`${form}s`);
		}
	}
	return [...forms];
}

interface TermSpec {
	readonly key: string;
	readonly display: string;
	readonly variants: readonly string[];
}

function buildTermSpecs(terms: readonly { readonly lower: string; readonly display: string }[]): TermSpec[] {
	const specs: TermSpec[] = [];
	for (const term of terms) {
		if (term.lower.length < 3 && !term.lower.includes("/")) continue;
		if (GENERIC_WORDS.has(term.lower) || GENERIC_SPANISH.has(term.lower)) continue;
		const variants = new Set<string>();
		const plain = /^[a-z]+$/.test(term.lower);
		const forms = plain ? wordForms(term.lower) : [term.lower];
		for (const form of forms) {
			variants.add(form);
			const translated = plain ? TRANSLATIONS.get(form) : undefined;
			if (translated) for (const other of translated) for (const variant of wordForms(other)) variants.add(variant);
		}
		specs.push({ key: term.lower, display: term.display, variants: [...variants].filter((variant) => variant.length >= 3).slice(0, 12) });
	}
	return specs;
}

function declaredLine(text: string, term: string): boolean {
	const lower = text.toLowerCase();
	let from = 0;
	for (;;) {
		const at = lower.indexOf(term, from);
		if (at < 0) return false;
		const before = lower.slice(Math.max(0, at - 90), at);
		if (/\b(?:function|class|const|let|var|interface|type|enum|def|fn|struct|trait|impl|func|module|namespace|record|val)\s*\*?\s*$/.test(before)) return true;
		from = at + 1;
	}
}

const symbolLike = (display: string): boolean => display !== display.toLowerCase() || /[_.\/\\-]/.test(display);

/** A path or file name mentioned in the need is already handled by the `named` signal, not as a rare word. */
const pathLikeTerm = (key: string): boolean =>
	/^(?:src|test|tests|docs|scripts|bench|tools|skills-bundle)\//.test(key) || /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|md|json|yaml|yml|html?|css|sh|ps1|bat|cmd)$/.test(key);

interface ContentStat {
	readonly display: string;
	count: number;
	firstLine: number;
	declaredLine?: number;
}

interface PathHit {
	readonly display: string;
	readonly factor: number;
}

/** Words of a path, splitting camelCase too: `profile` is not `file`, `armario-broker` is `armario` + `broker`. */
function splitPathSegment(segment: string): string[] {
	return segment
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((part) => part.toLowerCase());
}



interface FileEvidence {
	readonly path: string;
	named: boolean;
	readonly pathTerms: Map<string, PathHit>;
	readonly contentTerms: Map<string, ContentStat>;
	readonly historyWords: Map<string, number>;
}

const idf = (df: number, total: number): number => Math.log(1 + (total - df + 0.5) / (df + 0.5));

/** Parses `git log --name-only` groups into commits of allowed paths, newest first. */
function parseLogPaths(stdout: string, allowed: ReadonlySet<string>): string[][] {
	const commits: string[][] = [];
	let current: string[] | null = null;
	for (const raw of stdout.split(/\r?\n/)) {
		const line = raw.trimEnd();
		if (line.startsWith("@@")) {
			current = [];
			commits.push(current);
			continue;
		}
		if (!current || !line.trim()) continue;
		const path = line.replace(/\\/g, "/").replace(/^\.\//, "");
		const known = allowed.has(path) ? path : [...allowed].find((candidate) => candidate.toLowerCase() === path.toLowerCase());
		if (!known) continue;
		if (!current.includes(known)) current.push(known);
		if (commits.length > MAX_LOG_COMMITS) break;
	}
	return commits.filter((files) => files.length > 0).slice(0, MAX_LOG_COMMITS);
}

/**
 * Predicts the files a need will probably touch, most useful first. Uses the working tree file list, file names, `git grep`
 * fixed strings (per-file counts and document frequency, never a line budget), a bounded `git log --name-only` for a mild
 * recency/frequency prior and co-change, and the files that earlier runs about the same rare words changed. Never throws.
 */
export async function predictFiles(options: PredictFilesOptions): Promise<PredictedFile[]> {
	const started = Date.now();
	const bound = Math.max(1, Math.min(options.timeoutMs ?? PREDICT_BOUND_MS, PREDICT_BOUND_MS));
	const deadline = started + bound;
	const left = (): number => Math.max(0, deadline - Date.now());
	try {
		const need = typeof options.need === "string" ? options.need : "";
		const dir = options.workingDir;
		if (!need.trim() || !dir || options.signal?.aborted) return [];
		let cachedEnv: NodeJS.ProcessEnv | null = null;
		let envFailed = false;
		const runner: GitRunner =
			options.runGit ??
			((runDir, args, timeoutMs, maxBuffer, signal) => {
				if (envFailed || timeoutMs <= 0 || signal?.aborted) return Promise.resolve({ ok: false, stdout: "" });
				if (cachedEnv === null) {
					try {
						cachedEnv = { ...safeGitEnv(runDir), GIT_TERMINAL_PROMPT: "0" };
					} catch {
						envFailed = true;
						return Promise.resolve({ ok: false, stdout: "" });
					}
				}
				return realGit(runDir, cachedEnv, args, timeoutMs, maxBuffer, signal);
			});
		const listed = await askGit(runner, dir, ["ls-files", "-co", "--exclude-standard", "-z"], deadline, options.signal);
		if (!listed.ok || !listed.stdout || options.signal?.aborted) return [];
		const rawPaths = [...new Set(listed.stdout.split("\0").filter(Boolean).map((path) => path.replace(/\\/g, "/")))].slice(0, MAX_CANDIDATES);
		const paths: string[] = [];
		for (const path of rawPaths) {
			if (left() <= 0) break;
			if (forbiddenReason(dir, join(dir, path)) === null) paths.push(path);
		}
		if (paths.length === 0) return [];
		const allowed = new Map(paths.map((path) => [path.toLowerCase(), path]));
		const allowedSet = new Set(paths);

		const words = needWords(need);
		const terms = buildTermSpecs(needTerms(need, words));
		const termByKey = new Map(terms.map((term) => [term.key, term]));
		const evidence = new Map<string, FileEvidence>();
		const entryOf = (path: string): FileEvidence => {
			let entry = evidence.get(path);
			if (!entry) {
				entry = { path, named: false, pathTerms: new Map(), contentTerms: new Map(), historyWords: new Map() };
				evidence.set(path, entry);
			}
			return entry;
		};

		const tokens = needTokens(need);
		for (const path of paths) {
			const lower = path.toLowerCase();
			const base = lower.split("/").pop() ?? lower;
			for (const token of tokens) {
				if (token === lower || token === base || (token.includes("/") && (lower.endsWith(`/${token}`) || token.endsWith(`/${lower}`)))) {
					entryOf(path).named = true;
					break;
				}
			}
			const segments = path.split("/");
			const baseSegment = segments.pop() ?? path;
			const baseWords = splitPathSegment(baseSegment);
			const allWords = [...baseWords, ...segments.flatMap(splitPathSegment)];
			for (const term of terms) {
				let factor = 0;
				for (const variant of term.variants) {
					if (baseWords.includes(variant)) factor = Math.max(factor, 2.2);
					else if (baseWords.some((word) => word.startsWith(variant))) factor = Math.max(factor, 1.8);
					else if (allWords.some((word) => word === variant || word.startsWith(variant))) factor = Math.max(factor, 0.75);
				}
				if (factor > 0) entryOf(path).pathTerms.set(term.key, { display: term.display, factor });
			}
		}

		// History from the ledger: files changed by earlier runs that share rare words (hashed in the ledger) with this need.
		const runs = (options.history ?? []).filter(
			(record) => record.kind === "run" && record.exclusive !== false && Array.isArray(record.changed) && record.changed.length > 0 && Array.isArray(record.words) && record.words.length > 0,
		);
		if (runs.length > 0 && words.length > 0) {
			const hashes = wordHashes(words);
			const wordOf = new Map(hashes.map((hash, index) => [hash, words[index]!]));
			const seenIn = new Map<string, number>();
			for (const record of runs) for (const hash of new Set(record.words)) if (wordOf.has(hash)) seenIn.set(hash, (seenIn.get(hash) ?? 0) + 1);
			for (const record of runs) {
				const shared = [...new Set(record.words)].filter((hash) => wordOf.has(hash));
				if (shared.length === 0) continue;
				for (const changed of record.changed ?? []) {
					const path = changed.replace(/\\/g, "/").replace(/^\.\//, "");
					if (!allowedSet.has(path)) continue;
					const entry = entryOf(path);
					for (const hash of shared) {
						const word = wordOf.get(hash)!;
						const weight = 1 / (1 + Math.log2(1 + (seenIn.get(hash) ?? 1)));
						if (weight > (entry.historyWords.get(word) ?? 0)) entry.historyWords.set(word, weight);
					}
				}
			}
		}

		// Content and history run together: one small `git grep -c` per term (exact per-file counts and document
		// frequency; tiny output, so frequent words cannot use a line budget), one declaration grep for line numbers and
		// symbols, and one bounded `git log --name-only` for the recency/frequency prior and co-change.
		const pathKeys = new Set<string>();
		for (const entry of evidence.values()) for (const key of entry.pathTerms.keys()) pathKeys.add(key);
		const grepTerms = [...terms].sort((a, b) => Number(pathKeys.has(b.key)) - Number(pathKeys.has(a.key)) || b.key.length - a.key.length).slice(0, MAX_GREP_TERMS);
		const escaped = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const allVariants = [...new Set(grepTerms.flatMap((term) => term.variants))].sort((a, b) => b.length - a.length);
		const declarationPattern = allVariants.length
			? `((function|class|const|let|var|interface|type|enum|def|fn|struct|trait|impl|func|module|namespace|record|val)[[:space:]]+[A-Za-z0-9_$.]*)(${allVariants.map(escaped).join("|")})`
			: "";
		const logArgs = ["-c", "core.quotepath=false", "log", "--no-merges", "--no-renames", "-n", String(MAX_LOG_COMMITS), "--name-only", "--pretty=format:@@", options.historyRef ?? "HEAD", "--"];
		const declarationArgs = declarationPattern
			? ["-c", "core.quotepath=false", "-c", "color.ui=false", "grep", "--untracked", "-n", "-I", "-i", "-E", "-e", declarationPattern, "--"]
			: null;
		const termArgs = grepTerms.map((term) => [
			"-c", "core.quotepath=false", "-c", "color.ui=false", "grep", "--untracked", "-c", "-I", "-i", "-F",
			...term.variants.flatMap((variant) => ["-e", variant]),
			"--",
		]);
		const lineArgs = ["-c", "core.quotepath=false", "grep", "--untracked", "-c", "-I", "-E", "-e", "^", "--"];
		const [logged, declaredRun, lineRun, ...termRuns] = await Promise.all([
			askGit(runner, dir, logArgs, deadline, options.signal),
			declarationArgs ? askGit(runner, dir, declarationArgs, deadline, options.signal) : Promise.resolve({ ok: false, stdout: "" }),
			askGit(runner, dir, lineArgs, deadline, options.signal),
			...termArgs.map((args) => askGit(runner, dir, args, deadline, options.signal)),
		]);
		if (options.signal?.aborted) return [];
		const lineCounts = new Map<string, number>();
		if (lineRun.ok && lineRun.stdout) {
			for (const raw of lineRun.stdout.split(/\r?\n/)) {
				if (!raw) continue;
				const cut = raw.lastIndexOf(":");
				if (cut <= 0) continue;
				const count = Number(raw.slice(cut + 1));
				if (!Number.isFinite(count) || count <= 0) continue;
				const rawPath = raw.slice(0, cut).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
				const path = allowed.get(rawPath);
				if (path) lineCounts.set(path, count);
			}
		}
		let lineTotal = 0;
		for (const count of lineCounts.values()) lineTotal += count;
		const avgLines = Math.max(1, lineCounts.size > 0 ? lineTotal / lineCounts.size : 400);

		const parseCounts = (stdout: string, spec: TermSpec): void => {
			if (!stdout) return;
			for (const raw of stdout.split(/\r?\n/)) {
				if (!raw) continue;
				const cut = raw.lastIndexOf(":");
				if (cut <= 0) continue;
				const count = Number(raw.slice(cut + 1));
				if (!Number.isFinite(count) || count <= 0) continue;
				const rawPath = raw.slice(0, cut).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
				const path = allowed.get(rawPath);
				if (!path) continue;
				const entry = entryOf(path);
				let stat = entry.contentTerms.get(spec.key);
				if (!stat) {
					stat = { display: spec.display, count: 0, firstLine: 1 };
					entry.contentTerms.set(spec.key, stat);
				}
				stat.count += count;
			}
		};
		termRuns.forEach((run, index) => {
			const spec = grepTerms[index];
			if (!run.ok || !spec) return;
			parseCounts(run.stdout, spec);
		});
		if (declaredRun.ok && declaredRun.stdout) {
			const lines = declaredRun.stdout.split(/\r?\n/);
			if (!declaredRun.stdout.endsWith("\n")) lines.pop();
			for (const line of lines) {
				if (!line) continue;
				const first = line.indexOf(":");
				if (first <= 0) continue;
				const second = line.indexOf(":", first + 1);
				if (second < 0) continue;
				const rawPath = line.slice(0, first).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
				const path = allowed.get(rawPath);
				if (!path) continue;
				const lineNo = Number(line.slice(first + 1, second));
				if (!Number.isInteger(lineNo) || lineNo < 1) continue;
				const text = line.slice(second + 1);
				const lowerLine = text.toLowerCase();
				const entry = entryOf(path);
				for (const spec of grepTerms) {
					if (!spec.variants.some((variant) => lowerLine.includes(variant) && declaredLine(text, variant)) && !declaredLine(text, spec.display.toLowerCase())) continue;
					let stat = entry.contentTerms.get(spec.key);
					if (!stat) {
						stat = { display: spec.display, count: 0, firstLine: 1 };
						entry.contentTerms.set(spec.key, stat);
					}
					if (stat.declaredLine === undefined || lineNo < stat.declaredLine) stat.declaredLine = lineNo;
				}
			}
		}
		const commits = logged.ok && logged.stdout ? parseLogPaths(logged.stdout, allowedSet) : [];
		const changeFreq = new Map<string, number>();
		const recency = new Map<string, number>();
		commits.forEach((files, index) => {
			const weight = 1 / (1 + index / 40);
			for (const path of files) {
				changeFreq.set(path, (changeFreq.get(path) ?? 0) + 1);
				recency.set(path, (recency.get(path) ?? 0) + weight);
			}
		});

		// Document frequency per term, over the allowed files, from per-file presence (path or content).
		const totalFiles = Math.max(1, paths.length);
		const docFreq = new Map<string, number>();
		const pathFreq = new Map<string, number>();
		for (const entry of evidence.values()) {
			for (const key of entry.pathTerms.keys()) pathFreq.set(key, (pathFreq.get(key) ?? 0) + 1);
			const seen = new Set<string>([...entry.pathTerms.keys(), ...entry.contentTerms.keys()]);
			for (const key of seen) docFreq.set(key, (docFreq.get(key) ?? 0) + 1);
		}
		const commonLimit = Math.max(1.5, totalFiles * 0.03);
		const isCommon = (key: string): boolean => (docFreq.get(key) ?? 0) > commonLimit;
		const veryRareLimit = Math.min(commonLimit - 0.5, Math.max(2, totalFiles * 0.004));
		const isVeryRare = (key: string): boolean => {
			const df = docFreq.get(key) ?? 0;
			return df <= veryRareLimit && df < commonLimit;
		};

		const needsTests = aboutTests(need, words);
		const wantsDocs = aboutDocs(need, words);
		const kindFactor = (path: string): number => {
			const test = isTestFile(path);
			if (test) return needsTests ? 1 : 0.25;
			if (isDocsFile(path)) return wantsDocs ? 1.3 : 0.28;
			if (isScriptFile(path)) return wantsDocs ? 0.8 : 0.32;
			if (isCodePath(path)) return 1;
			return wantsDocs ? 0.9 : 0.4;
		};

		interface Draft {
			entry: FileEvidence;
			score: number;
			direct: number;
			prior: number;
			termKeys: Set<string>;
			rareKeys: number;
			declaredRare: boolean;
			named: boolean;
			hasContent: boolean;
			bestContent: { key: string; display: string; stat: ContentStat; weight: number; declared: boolean } | null;
			bestDeclared: { key: string; display: string; stat: ContentStat; weight: number } | null;
			bestHistory: { word: string; weight: number } | null;
			bestPath: { key: string; display: string; factor: number; weight: number } | null;
		}
		const drafts: Draft[] = [];
		for (const entry of evidence.values()) {
			const termKeys = new Set<string>();
			let pathScore = 0;
			let bestPath: Draft["bestPath"] = null;
			for (const [key, hit] of entry.pathTerms) {
				const weight = idf(pathFreq.get(key) ?? 1, totalFiles) * hit.factor * 0.9;
				pathScore += weight;
				termKeys.add(key);
				if ((!bestPath || weight > bestPath.weight) && (entry.pathTerms.get(key)?.factor ?? 0) > 0.9) bestPath = { key, display: hit.display, factor: hit.factor, weight };
			}
			const basePath = bestPath;
			let contentScore = 0;
			let bestContent: Draft["bestContent"] = null;
			let bestDeclared: Draft["bestDeclared"] = null;
			let declaredRare = false;
			for (const [key, stat] of entry.contentTerms) {
				const termIdf = idf(docFreq.get(key) ?? 1, totalFiles);
				const lenNorm = 0.25 + 0.75 * ((lineCounts.get(entry.path) ?? avgLines) / avgLines);
				const tf = stat.count / (stat.count + 1.2 * lenNorm);
				const declared = stat.declaredLine !== undefined;
				const weight = termIdf * tf * (declared ? 2.3 : 1) * 1.8;
				contentScore += weight;
				termKeys.add(key);
				const candidate = { key, display: stat.display, stat, weight, declared };
				if (!bestContent || weight > bestContent.weight) bestContent = candidate;
				if (declared && (!bestDeclared || weight > bestDeclared.weight)) bestDeclared = candidate;
				if (declared && isVeryRare(key) && symbolLike(stat.display) && !pathLikeTerm(key)) declaredRare = true;
			}
			let historyScore = 0;
			let bestHistory: Draft["bestHistory"] = null;
			for (const [word, weight] of entry.historyWords) {
				historyScore += weight;
				if (!bestHistory || weight > bestHistory.weight) bestHistory = { word, weight };
			}
			const direct = pathScore + contentScore + historyScore * 3;
			const prior = 0.6 * Math.log1p(changeFreq.get(entry.path) ?? 0) + 0.8 * Math.log1p(recency.get(entry.path) ?? 0);
			const raw = direct + prior;
			if (raw <= 0) continue;
			let rareKeys = 0;
			for (const key of termKeys) if (isVeryRare(key) && !pathLikeTerm(key)) rareKeys += 1;
			drafts.push({
				entry,
				score: raw,
				direct,
				prior,
				termKeys,
				rareKeys,
				declaredRare,
				named: entry.named,
				hasContent: bestContent !== null,
				bestContent,
				bestDeclared,
				bestHistory,
				bestPath: basePath,
			});
		}

		// Co-change: files that usually change together with the strongest direct candidates, from the same log call.
		const seeds = drafts
			.filter((draft) => draft.direct > 0)
			.sort((a, b) => b.direct - a.direct || (a.entry.path < b.entry.path ? -1 : 1))
			.slice(0, 8);
		const coBonus = new Map<string, { weight: number; seed: string }>();
		if (seeds.length > 0 && commits.length > 0) {
			const seedPaths = new Map(seeds.map((draft) => [draft.entry.path, draft]));
			const seedFreq = new Map<string, number>();
			for (const files of commits) for (const path of files) if (seedPaths.has(path)) seedFreq.set(path, (seedFreq.get(path) ?? 0) + 1);
			const coCounts = new Map<string, Map<string, number>>();
			for (const seed of seedPaths.keys()) coCounts.set(seed, new Map());
			for (const files of commits) {
				for (const seed of files) {
					const counts = coCounts.get(seed);
					if (!counts) continue;
					for (const other of files) {
						if (other === seed) continue;
						counts.set(other, (counts.get(other) ?? 0) + 1);
					}
				}
			}
			for (const [seed, counts] of coCounts) {
				const freq = seedFreq.get(seed) ?? 0;
				const seedScore = seedPaths.get(seed)?.direct ?? 1;
				for (const [other, count] of counts) {
					const ratio = count / (freq + 2);
					const weight = ratio * (1 + 0.5 * Math.log1p(count)) * 6 * Math.min(1, seedScore / 8);
					if (weight <= 0) continue;
					const previous = coBonus.get(other);
					if (!previous || weight > previous.weight) coBonus.set(other, { weight, seed });
				}
			}
		}

		const results: { path: string; line: number; reason: string; score: number; strong: boolean }[] = [];
		for (const draft of drafts) {
			const { entry } = draft;
			const coverage = 1 + 0.25 * Math.max(0, draft.termKeys.size - 1);
			const co = coBonus.get(entry.path);
			const rawScore = (draft.named ? 100 : 0) + draft.direct * coverage + (co?.weight ?? 0) * 2.5 + draft.prior * 3.5;
			if (rawScore <= 0) continue;
			const factor = kindFactor(entry.path);
			const score = rawScore * factor;
			const logKnown = logged.ok && commits.length > 0;
			const strong =
				(draft.named && (!logKnown || (changeFreq.get(entry.path) ?? 0) > 0)) ||
				(factor >= 0.6 &&
					(draft.declaredRare ||
						draft.rareKeys >= 2 ||
						(draft.rareKeys >= 1 && draft.termKeys.size >= 4 && (draft.prior > 0.5 || (co?.weight ?? 0) > 0))));

			let line = 1;
			const chosenContent = draft.bestDeclared
				? { display: draft.bestDeclared.display, stat: draft.bestDeclared.stat, declared: true }
				: draft.bestContent
					? { display: draft.bestContent.display, stat: draft.bestContent.stat, declared: draft.bestContent.declared }
					: null;
			if (chosenContent) line = chosenContent.stat.declaredLine ?? chosenContent.stat.firstLine;
			else if (co && !draft.named) line = 1;
			let reason: string;
			if (draft.named) reason = "named in the need";
			else if (draft.bestHistory) reason = `history: earlier work with "${draft.bestHistory.word}"`;
			else if (chosenContent?.declared) reason = `declares "${chosenContent.display}"`;
			else if (chosenContent) reason = `matches "${chosenContent.display}"`;
			else if (draft.bestPath) reason = `name matches "${draft.bestPath.display}"`;
			else if (co) reason = `changes with "${co.seed}"`;
			else reason = "recently changed";
			results.push({ path: entry.path, line, reason: redactSecretsInText(reason), score, strong });
		}
		const byPath = new Map(results.map((result) => [result.path.toLowerCase(), result]));
		for (const result of results) {
			if (needsTests || !isTestFile(result.path)) continue;
			const sourcePath = result.path
				.replace(/(^|\/)(?:__tests__|tests?|spec)\//i, "$1")
				.replace(/\.(?:test|spec)(\.[^./]+)$/i, "$1")
				.replace(/_test(\.[^./]+)$/i, "$1")
				.toLowerCase();
			if (sourcePath === result.path.toLowerCase()) continue;
			const source =
				byPath.get(sourcePath) ??
				results.find((candidate) => !isTestFile(candidate.path) && (candidate.path.toLowerCase().endsWith(`/${sourcePath}`) || candidate.path.toLowerCase().split("/").pop() === sourcePath.split("/").pop()));
			if (source && source !== result) result.score = Math.min(result.score, source.score * 0.9);
		}
		results.sort((a, b) => b.score - a.score || Number(isTestFile(a.path)) - Number(isTestFile(b.path)) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		return results.slice(0, Math.max(1, Math.min(options.limit ?? MAX_RESULTS, MAX_RESULTS)));
	} catch {
		return [];
	}
}
