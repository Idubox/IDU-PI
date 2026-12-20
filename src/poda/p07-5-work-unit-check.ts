/**
 * PODA P07.5 - deterministic work unit check, run before an executor is called
 * and after every attempt.
 *
 * A text search such as "contains known" cannot tell whether a unit is done. A
 * module check typechecks the file, requires its exports and their kind, limits
 * its imports and globals, and calls its functions with controller-owned cases.
 *
 * Candidate code is untrusted, so it runs in a hardened container without
 * network, credentials or write access to the workspace. The container receives
 * the calls only; the expected results stay on the host, which compares them.
 *
 * Passing is PARTIAL acceptance: it can save an inference, never approve a
 * mission. Final acceptance stays with El Pellizco.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runDocker, type Docker } from "../lab.js";
import { runInPodaSandbox, SANDBOX_NODE_FLAGS } from "./sandbox/windows-sandbox.js";
import {
	buildP07HardenedDockerCreateArgs,
	resolveP07ImmutableLocalImage,
} from "./p07-docker-isolation.js";

export type PodaModuleExportKind = "function" | "string" | "number" | "boolean" | "object";

export interface PodaAllowedMarkup {
	readonly tags: readonly string[];
	readonly attributes: readonly string[];
	readonly cssProperties: readonly string[];
	readonly cssFunctions: readonly string[];
	/** Values of `data-card` that must be on a `<details>` element. */
	readonly detailsCards: readonly string[];
}

export interface PodaModuleBehaviourCase {
	readonly id: string;
	/** Name of the exported function to call. */
	readonly call: string;
	/**
	 * JSON arguments. `{"$ref": "<case id>"}` passes the value an earlier case
	 * returned and `{"$undefined": true}` passes `undefined`.
	 */
	readonly args: readonly unknown[];
	readonly expect: {
		readonly equals?: unknown;
		/**
		 * Every listed field must match; extra fields are allowed. Arrays must have
		 * equal length, unless the pattern is `{"$includes": [...]}`, which only
		 * requires one matching element per entry.
		 */
		readonly matches?: unknown;
		readonly contains?: readonly string[];
		readonly excludes?: readonly string[];
		/**
		 * The first line that names `first` must also hold every entry of `holds`.
		 * Case and the separator after a label do not matter. With `html`, the lines a reader sees.
		 */
		readonly sameLine?: readonly {
			readonly first: string;
			readonly holds: readonly string[];
			/** What `first` is, when several fields of the arguments hold that value. */
			readonly field?: string;
		}[];
		/** Wherever the text shows one of these labels, its value follows exactly: no currency sign and no rounding. */
		readonly exactAfter?: readonly (readonly [label: string, value: string])[];
		/**
		 * Lists of lines inside the returned object: in the item of `list` with that id, one
		 * line has to hold every text of each group, whatever separates labels and values.
		 */
		readonly itemLines?: {
			readonly list: string;
			readonly text: string;
			readonly holds: Readonly<Record<string, readonly (readonly string[])[]>>;
		};
		/** The text is HTML and uses nothing outside these lists. */
		readonly html?: PodaAllowedMarkup;
		/** The value must equal what another case returned. */
		readonly sameAs?: string;
		/** The call must not modify its arguments. */
		readonly argumentsUnchanged?: boolean;
	};
}

export interface PodaWorkUnitModuleCheck {
	readonly id: string;
	readonly path: string;
	readonly exports: readonly { readonly name: string; readonly kind: PodaModuleExportKind }[];
	/** Exact module specifiers the file may import, value or type. */
	readonly allowedImports: readonly string[];
	readonly forbiddenGlobals?: readonly string[];
	/** Files the mission cannot write. Any other local module it reaches follows the same rules. */
	readonly approvedFiles?: readonly string[];
	readonly cases: readonly PodaModuleBehaviourCase[];
	/** For test files: they must pass, and fail once the module they cover stops working. */
	readonly nodeTest?: {
		readonly minimumTests: number;
		readonly mustFailWithout: string;
	} | null;
}

export interface PodaWorkUnitModuleCheckResult {
	readonly checkId: string;
	readonly path: string;
	/** False when the check could not run; it then proves nothing either way. */
	readonly conclusive: boolean;
	readonly passed: boolean;
	readonly failures: readonly string[];
	readonly casesPassed: number;
	readonly casesTotal: number;
}

/** Globals a passive module has no reason to touch. */
export const PODA_PASSIVE_MODULE_FORBIDDEN_GLOBALS = Object.freeze([
	"process",
	"console",
	"globalThis",
	"global",
	"require",
	"module",
	"eval",
	"Function",
	"fetch",
	"WebSocket",
	"XMLHttpRequest",
	"setTimeout",
	"setInterval",
	"setImmediate",
]);

const RESULT_MARKER = "PODA_UNIT_CHECK_RESULT";

/** Controller-owned probe. It reports what it observed and never what was expected. */
export const PODA_UNIT_CHECK_SCRIPT = String.raw`'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { randomUUID } = require('crypto');
const { pathToFileURL } = require('url');

const MAX_VALUE_BYTES = 1024 * 1024;

function resolveArg(arg, values) {
  if (arg === null || typeof arg !== 'object') return arg;
  if (Array.isArray(arg)) return arg.map((entry) => resolveArg(entry, values));
  if (arg.$undefined === true) return undefined;
  if (typeof arg.$ref === 'string') {
    if (!values.has(arg.$ref)) throw new Error('case ' + arg.$ref + ' returned no value');
    return values.get(arg.$ref);
  }
  const out = {};
  for (const key of Object.keys(arg)) out[key] = resolveArg(arg[key], values);
  return out;
}

async function child(modulePath) {
  // Taken before the candidate loads: its code shares this process.
  const { seal, cases } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const write = fs.writeSync;
  const exit = process.exit.bind(process);
  const { stringify, parse } = JSON;
  const results = [];
  const values = new Map();
  let loaded = null;
  let loadError = null;
  try { loaded = await import(pathToFileURL(modulePath).href); }
  catch (err) { loadError = String(err && err.message || err).slice(0, 300); }
  for (const entry of cases) {
    if (!loaded) { results.push({ id: entry.id, ok: false, error: 'module did not load: ' + loadError }); continue; }
    try {
      const args = entry.args.map((arg) => resolveArg(arg, values));
      const before = stringify(args);
      if (typeof loaded[entry.call] !== 'function') throw new Error(entry.call + ' is not a function');
      const value = await loaded[entry.call](...args);
      const text = stringify(value);
      if (text !== undefined && text.length > MAX_VALUE_BYTES) throw new Error('result is too large');
      values.set(entry.id, value);
      results.push({ id: entry.id, ok: true, defined: text !== undefined, value: text === undefined ? null : parse(text), argumentsUnchanged: stringify(args) === before });
    } catch (err) {
      results.push({ id: entry.id, ok: false, error: String(err && err.message || err).slice(0, 300) });
    }
  }
  write(1, '\n' + seal + stringify(results) + '\n');
  exit(0);
}

let runs = 0;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Input and output go through files, not pipes: inside PODA's Windows sandbox Node cannot create its pipes. A child
// that writes more than the limit, or runs past 30 s, is stopped: the files never grow far past what is read.
function run(args, input, cwd) {
  const base = path.join(TMP, 'poda-run-' + process.pid + '-' + (++runs));
  fs.writeFileSync(base + '.in', input);
  const fds = [fs.openSync(base + '.in', 'r'), fs.openSync(base + '.out', 'w'), fs.openSync(base + '.err', 'w')];
  const read = (file) => {
    try {
      const fd = fs.openSync(file, 'r');
      try { const buffer = Buffer.alloc(Math.min(fs.fstatSync(fd).size, MAX_OUTPUT_BYTES)); fs.readSync(fd, buffer, 0, buffer.length, 0); return buffer.toString('utf8'); }
      finally { fs.closeSync(fd); }
    } catch { return ''; }
  };
  return new Promise((resolve) => {
    let stopped = null;
    let finished = false;
    let child = null;
    let watch = null;
    let timer = null;
    const done = (status, error) => {
      if (finished) return;
      finished = true;
      clearInterval(watch);
      clearTimeout(timer);
      // Output that was not read whole proves nothing, even from a child that ended between two looks.
      try { if (!stopped && fs.fstatSync(fds[1]).size + fs.fstatSync(fds[2]).size > MAX_OUTPUT_BYTES) stopped = new Error('output past the limit'); } catch {}
      for (const fd of fds) { try { fs.closeSync(fd); } catch {} }
      const result = { status: stopped ? null : status, error: stopped || error, stdout: read(base + '.out'), stderr: read(base + '.err') };
      for (const suffix of ['.in', '.out', '.err']) fs.rmSync(base + suffix, { force: true });
      resolve(result);
    };
    const stop = (reason) => { if (!stopped) { stopped = new Error(reason); try { child.kill('SIGKILL'); } catch {} } };
    try {
      child = cp.spawn(process.execPath, args, {
        stdio: fds,
        cwd: cwd || path.dirname(args.find((arg) => path.isAbsolute(arg)) || __filename),
        env: {
          PATH: process.env.PATH || '', HOME: TMP, TEMP: TMP, TMP: TMP, SystemRoot: process.env.SystemRoot || '',
          // Windows refuses to start a process in the sandbox without it; the sandbox's Node needs its flags.
          ...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
          ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {})
        }
      });
    } catch (err) { done(null, err); return; }
    watch = setInterval(() => {
      try { if (fs.fstatSync(fds[1]).size + fs.fstatSync(fds[2]).size > MAX_OUTPUT_BYTES) stop('output past the limit'); } catch {}
    }, 50);
    timer = setTimeout(() => stop('timed out'), 30000);
    child.once('error', (err) => done(null, err));
    child.once('exit', (status) => done(status, null));
  });
}

const WORKSPACE = path.resolve(process.env.PODA_UNIT_WORKSPACE || '/workspace');
const DEPS = path.resolve(process.env.PODA_UNIT_DEPS || '/deps/node_modules');
const TMP = path.resolve(process.env.PODA_UNIT_TMP || '/tmp');
const REQUEST = process.env.PODA_UNIT_REQUEST || '/probe/request.json';

function staticFacts(ts, program, file, check) {
  const checker = program.getTypeChecker();
  const imports = [];
  const globals = [];
  const forbidden = new Set(check.forbiddenGlobals);
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) imports.push(node.moduleSpecifier.text);
    else if (ts.isExternalModuleReference(node)) imports.push(node.expression && node.expression.text || '(computed)');
    else if (ts.isImportTypeNode(node)) imports.push(ts.isLiteralTypeNode(node.argument) ? node.argument.literal.text : '(computed)');
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      imports.push(node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) ? node.arguments[0].text : '(computed)');
    } else if (ts.isIdentifier(node) && forbidden.has(node.text)) {
      // A local name or a property may reuse the word; only the global counts.
      const parent = node.parent;
      const isName = (ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isPropertyAssignment(parent) && parent.name === node) || ts.isPropertySignature(parent) || ts.isQualifiedName(parent);
      const symbol = isName ? null : checker.getSymbolAtLocation(node);
      const local = symbol && (symbol.declarations || []).some((declaration) => declaration.getSourceFile() === file);
      if (!isName && !local) globals.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  const moduleSymbol = checker.getSymbolAtLocation(file);
  const exported = [];
  for (const symbol of moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []) {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    if (!(target.flags & ts.SymbolFlags.Value)) continue;
    const type = checker.getTypeOfSymbolAtLocation(target, file);
    const kind = type.getCallSignatures().length > 0 ? 'function'
      : type.flags & ts.TypeFlags.StringLike ? 'string'
      : type.flags & ts.TypeFlags.NumberLike ? 'number'
      : type.flags & ts.TypeFlags.BooleanLike ? 'boolean'
      : type.flags & ts.TypeFlags.Any ? 'any' : 'object';
    exported.push({ name: symbol.name, kind });
  }
  const diagnostics = [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map((entry) => {
    const line = entry.start === undefined ? 0 : file.getLineAndCharacterOfPosition(entry.start).line + 1;
    return 'TS' + entry.code + ' line ' + line + ': ' + ts.flattenDiagnosticMessageText(entry.messageText, ' ').replace(/\s+/g, ' ').slice(0, 360);
  });
  const suppressed = /@ts-(nocheck|ignore|expect-error)\b/.test(file.text);
  return { suppressed, imports: [...new Set(imports)], globals: [...new Set(globals)], exports: exported, diagnostics: diagnostics.slice(0, 10), diagnosticsCount: diagnostics.length };
}

async function nodeTest(file) {
  // In this process and by its name, from its folder: the sandbox lets no test runner start its own processes, nor
  // resolve a path through folders it may not read.
  const ran = await run(['--test', '--test-isolation=none', '--test-reporter=tap', path.basename(file)], '', path.dirname(file));
  const count = (name) => { const match = new RegExp('^# ' + name + ' (\\d+)$', 'm').exec(ran.stdout || ''); return match ? Number(match[1]) : null; };
  // Name and message of the first failing tests. The unit wrote them, so they tell it nothing about the acceptance.
  const failures = (ran.stdout || '').split(/^(?=(?:not )?ok \d+ - |# tests )/m).filter((part) => part.startsWith('not ok ')).slice(0, 5).map((part) => {
    const [, message] = /^  error: (.*(?:\n    .*|\n(?=\s*\n))*)/m.exec(part) || [null, ''];
    const short = (text, size) => text.replace(/\s+/g, ' ').trim().slice(0, size);
    return short(part.split('\n')[0].replace(/^not ok \d+ - /, ''), 80) + ': ' + short(message.replace(/^\|-?/, ''), 200);
  });
  return { exitCode: ran.status, tests: count('tests'), passed: count('pass'), failed: count('fail'), failures };
}

async function probe(ts, check, index) {
  const full = path.resolve(WORKSPACE, check.path);
  if (!full.startsWith(WORKSPACE + path.sep)) return { id: check.id, exists: false };
  if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) return { id: check.id, exists: false };
  const out = path.join(TMP, 'poda-unit-' + process.pid + '-' + index);
  const program = ts.createProgram([full], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    types: ['node'],
    typeRoots: [path.join(DEPS, '@types')],
    rootDir: WORKSPACE,
    outDir: out,
    noEmitOnError: false
  });
  const file = program.getSourceFile(full);
  const inherited = program.getSourceFiles().flatMap((source) => {
    const relative = path.relative(WORKSPACE, path.resolve(source.fileName)).split(path.sep).join('/');
    if (source === file || source.isDeclarationFile || relative.startsWith('..') || path.isAbsolute(relative) || check.approvedFiles.includes(relative)) return [];
    const found = staticFacts(ts, program, source, check);
    const imports = found.imports.filter((name) => !/^\.\.?\//.test(name) && !check.allowedImports.includes(name));
    return imports.length + found.globals.length > 0 ? [{ path: relative, imports, globals: found.globals }] : [];
  });
  const facts = { id: check.id, exists: true, ...staticFacts(ts, program, file, check), inherited, cases: null, nodeTest: null };
  // Code that reaches outside its declared responsibility is never executed.
  if (facts.imports.some((name) => !check.allowedImports.includes(name)) || facts.globals.length > 0 || inherited.length > 0) return facts;
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
  program.emit(undefined, (name, text) => {
    const target = path.resolve(name);
    if (!target.startsWith(out + path.sep)) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  });
  const emitted = (source) => path.join(out, path.relative(WORKSPACE, path.resolve(WORKSPACE, source)).replace(/\.ts$/, '.js'));
  if (check.cases.length > 0) {
    const seal = 'PODA_UNIT_CASES:' + randomUUID() + ':';
    const ran = await run([__filename, '--child', emitted(check.path)], JSON.stringify({ seal, cases: check.cases }));
    const lines = String(ran.stdout || '').split('\n').filter((entry) => entry.startsWith(seal));
    try { facts.cases = lines.length === 1 ? JSON.parse(lines[0].slice(seal.length)) : null; } catch { facts.cases = null; }
  }
  if (check.nodeTest) {
    const testFile = emitted(check.path);
    facts.nodeTest = { real: await nodeTest(testFile), withoutModule: null };
    const covered = emitted(check.nodeTest.mustFailWithout);
    const source = program.getSourceFile(path.resolve(WORKSPACE, check.nodeTest.mustFailWithout));
    if (source && fs.existsSync(covered)) {
      const names = staticFacts(ts, program, source, { forbiddenGlobals: [] }).exports.map((entry) => entry.name).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
      fs.writeFileSync(covered, names.map((name) => name === 'default' ? 'export default function () {}' : 'export function ' + name + '() {}').join('\n'));
      facts.nodeTest.withoutModule = await nodeTest(testFile);
    }
  }
  fs.rmSync(out, { recursive: true, force: true });
  return facts;
}

if (process.argv[2] === '--child') {
  child(process.argv[3]);
} else {
  const token = fs.readFileSync(0, 'utf8').split('\n')[0].trim();
  const ts = require(path.join(DEPS, 'typescript'));
  const request = JSON.parse(fs.readFileSync(REQUEST, 'utf8'));
  (async () => {
    const checks = [];
    for (const [index, check] of request.checks.entries()) {
      try { checks.push(await probe(ts, check, index)); }
      catch (err) { checks.push({ id: check.id, probeError: String(err && err.message || err).slice(0, 300) }); }
    }
    fs.writeSync(1, '\n${RESULT_MARKER}:' + token + ':' + JSON.stringify({ checks }) + '\n');
  })();
}
`;

interface ProbeCase {
	readonly id: string;
	readonly ok: boolean;
	readonly defined?: boolean;
	readonly value?: unknown;
	readonly error?: string;
	readonly argumentsUnchanged?: boolean;
}

interface ProbeTestRun {
	readonly exitCode: number | null;
	readonly tests: number | null;
	readonly passed: number | null;
	readonly failed: number | null;
	readonly failures?: readonly string[];
}

export interface PodaUnitProbeFacts {
	readonly id: string;
	readonly probeError?: string;
	readonly exists?: boolean;
	readonly suppressed?: boolean;
	readonly imports?: readonly string[];
	readonly globals?: readonly string[];
	/** Local modules it reaches that break the rules of this unit. */
	readonly inherited?: readonly {
		readonly path: string;
		readonly imports: readonly string[];
		readonly globals: readonly string[];
	}[];
	readonly exports?: readonly { readonly name: string; readonly kind: string }[];
	readonly diagnostics?: readonly string[];
	readonly diagnosticsCount?: number;
	readonly cases?: readonly ProbeCase[] | null;
	readonly nodeTest?: { readonly real: ProbeTestRun; readonly withoutModule: ProbeTestRun | null } | null;
}

/** What the container receives: the calls without any expected result. */
export function buildPodaUnitProbeRequest(checks: readonly PodaWorkUnitModuleCheck[]): unknown {
	return {
		checks: checks.map((check) => ({
			id: check.id,
			path: check.path,
			allowedImports: check.allowedImports,
			forbiddenGlobals: check.forbiddenGlobals ?? PODA_PASSIVE_MODULE_FORBIDDEN_GLOBALS,
			approvedFiles: check.approvedFiles ?? [],
			cases: check.cases.map(({ id, call, args }) => ({ id, call, args })),
			nodeTest: check.nodeTest ?? null,
		})),
	};
}

function matches(actual: unknown, expected: unknown): boolean {
	if (expected === null || typeof expected !== "object") return isDeepStrictEqual(actual, expected);
	if (Array.isArray(expected)) {
		return (
			Array.isArray(actual) &&
			actual.length === expected.length &&
			expected.every((entry, index) => matches(actual[index], entry))
		);
	}
	const { $includes: includes } = expected as { readonly $includes?: unknown };
	if (Array.isArray(includes)) {
		return (
			Array.isArray(actual) &&
			includes.every((pattern) => actual.some((entry) => matches(entry, pattern)))
		);
	}
	if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
	return Object.entries(expected).every(
		([key, value]) => Object.hasOwn(actual, key) && matches((actual as Record<string, unknown>)[key], value),
	);
}

/** Paths where `matches` fails, so that a repair knows which fields to look at. */
function mismatches(actual: unknown, expected: unknown, path = ""): string[] {
	if (matches(actual, expected)) return [];
	const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
	if (plain(actual) && plain(expected) && !("$includes" in expected)) {
		return Object.entries(expected).flatMap(([key, value]) => mismatches(actual[key], value, path ? `${path}.${key}` : key));
	}
	if (Array.isArray(actual) && Array.isArray(expected) && actual.length === expected.length) {
		return [...new Set(expected.flatMap((value, index) => mismatches(actual[index], value, `${path}[]`)))];
	}
	if (Array.isArray(actual) && Array.isArray(expected)) return [`${path} has ${actual.length} entries instead of ${expected.length}`];
	return [path];
}

const BLOCK_TAGS = "p|div|li|tr|section|article|details|summary|header|main|ul|ol|table|thead|tbody|h[1-6]|br|style|head|body|html";

/** Whole words: `gross 41815` does not show `gross 4181`, and the acceptance takes no dot after a number either. */
function showsField(line: string, part: string): boolean {
	const wanted = plainFields(part).trim().replace(/[.*+?^${}()[\]\\]/g, "\\$&");
	if (wanted === "") return line.trim() !== "";
	return new RegExp(`(?<![\\w.])${wanted}${/\s[\d.]+$/.test(part) ? "(?![\\w.])" : "(?!\\w|\\.\\w)"}`).test(line);
}

const plainFields = (text: string): string => text.toLowerCase().replace(/[\s:=|-]+/g, " ");

/** Lines as a reader sees them: block elements start a line, inline ones do not. */
function htmlLines(text: string): string[] {
	const entities: Readonly<Record<string, string>> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&amp;": "&" };
	return text
		.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "\n")
		.replace(new RegExp(`</?(?:${BLOCK_TAGS})\\b[^>]*>`, "gi"), "\n")
		.replace(/<[^>]*>/g, " ")
		.replace(/&(?:lt|gt|quot|#39|#x27|amp);/gi, (entity) => entities[entity.toLowerCase()]!)
		.split(/\r?\n/);
}

/** Names outside the allowed lists. It is not a parser of hostile HTML: the protected acceptance is. */
function markupFailures(text: string, allowed: PodaAllowedMarkup): string[] {
	const failures = new Set<string>();
	const cards = new Set<string>();
	const only = (kind: string, name: string, list: readonly string[]): void => {
		if (!list.includes(name.toLowerCase())) failures.add(`${kind} ${name.toLowerCase()} is not allowed`);
	};
	const declarations = (css: string): void => {
		for (const declaration of css.split(";").map((entry) => entry.trim()).filter(Boolean)) {
			const colon = declaration.indexOf(":");
			only("CSS property", colon < 0 ? declaration : declaration.slice(0, colon).trim(), allowed.cssProperties);
			for (const [, name] of declaration.slice(colon + 1).matchAll(/([a-z_-][\w-]*)\s*\(/gi)) only("CSS function", name!, allowed.cssFunctions);
		}
	};
	const rest = text.replace(/^\s*<!doctype html>/i, "").replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_all, css: string) => {
		const rules = css.replace(/\/\*[\s\S]*?\*\//g, " ");
		if (rules.includes("@")) failures.add("CSS at-rule is not allowed");
		for (const [, block] of rules.matchAll(/\{([^{}]*)\}/g)) declarations(block!);
		return "<style></style>";
	});
	const outside = rest.replace(/<\/?([a-z][a-z0-9-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi, (_all, tag: string, attributes: string) => {
		only("tag", tag, allowed.tags);
		for (const [, name, double, single] of attributes.matchAll(/([a-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|[^\s"'>]+))?/gi)) {
			only("attribute", name!, allowed.attributes);
			if (tag.toLowerCase() === "details" && name!.toLowerCase() === "data-card") cards.add(double ?? single ?? "");
			if (name!.toLowerCase() === "style") declarations(double ?? single ?? "");
		}
		return "";
	});
	if (outside.includes("<")) failures.add("markup that is not a tag is not allowed");
	const missing = allowed.detailsCards.filter((id) => !cards.has(id));
	if (missing.length > 0) failures.add(`no <details data-card="<id>"> for the cards ${missing.join(" ")}`);
	return [...failures];
}

/**
 * Names the field of the arguments that an expected text comes from, so a repair
 * learns which field its output lacks and not a test value it could write as a constant.
 */
function describeExpected(text: string, args: readonly unknown[], sibling = ""): string {
	const fields = (value: unknown, matched: (shown: string) => boolean, path: string): string[] => {
		if (value === null || typeof value !== "object") return value !== undefined && matched(String(value)) ? [path || "argument"] : [];
		return Object.entries(value).flatMap(([key, entry]) =>
			fields(entry, matched, Array.isArray(value) ? `${path}[]` : path ? `${path}.${key}` : key),
		);
	};
	const among = (matched: (shown: string) => boolean): string[] => args.flatMap((arg) => fields(arg, matched, ""));
	const container = /<([^>]*)\.[^.>]*>/.exec(sibling)?.[1];
	const words = text.trim().split(" ");
	for (let index = 0; index < words.length; index += 1) {
		const value = words.slice(index).join(" ");
		// `unknown` is the label that the contract sets, not a value of the view.
		if (value === "" || value === "unknown") continue;
		const exact = among((shown) => shown === value);
		const found = exact.length > 0 ? exact : among((shown) => shown.includes(value));
		if (found.length === 0) continue;
		// Several fields can hold the same value: the label and the line it belongs to tell which one is meant.
		const label = words[index - 1]?.toLowerCase();
		const score = (path: string): number => (label && path.toLowerCase().includes(label) ? 2 : 0) + (container && path.startsWith(`${container}.`) ? 1 : 0);
		const field = found.reduce((best, path) => (score(path) > score(best) ? path : best));
		return [...words.slice(0, index), `<${field}>`].join(" ");
	}
	return JSON.stringify(text);
}

/** Every reason why a case fails: each one that stayed hidden would cost another attempt. */
function caseFailures(
	entry: PodaModuleBehaviourCase,
	observed: ProbeCase | undefined,
	all: ReadonlyMap<string, ProbeCase>,
): string[] {
	const label = `behaviour ${entry.id} (${entry.call})`;
	if (!observed) return [`${label}: not observed`];
	if (!observed.ok) return [`${label}: ${observed.error ?? "failed"}`];
	const { expect } = entry;
	const failures: string[] = [];
	/** An argument, or a part of it, may be the value of an earlier case, as in the probe. */
	const resolveArg = (arg: unknown): unknown => {
		if (arg === null || typeof arg !== "object") return arg;
		if (Array.isArray(arg)) return arg.map(resolveArg);
		const { $undefined, $ref } = arg as { readonly $undefined?: unknown; readonly $ref?: unknown };
		if ($undefined === true) return undefined;
		if (typeof $ref === "string") return all.get($ref)?.value;
		return Object.fromEntries(Object.entries(arg).map(([key, value]) => [key, resolveArg(value)]));
	};
	const args = entry.args.map(resolveArg);
	const list = (items: readonly string[], limit: number): string => {
		const unique = [...new Set(items)];
		return `${unique.slice(0, limit).join(", ")}${unique.length > limit ? ` and ${unique.length - limit} more` : ""}`;
	};
	if ("equals" in expect && !isDeepStrictEqual(observed.value, expect.equals)) failures.push(`${label}: unexpected value`);
	if ("matches" in expect) {
		const wrong = mismatches(observed.value, expect.matches);
		if (wrong.length > 0) failures.push(`${label}: unexpected value${wrong[0] ? ` in ${list(wrong, 12)}` : ""}`);
	}
	if (expect.itemLines) {
		const { list: name, text, holds } = expect.itemLines;
		const items = (observed.value as Record<string, unknown> | null | undefined)?.[name];
		for (const [id, groups] of Object.entries(holds)) {
			const item = Array.isArray(items) ? items.find((entry) => entry?.id === id) : undefined;
			const lines = Array.isArray(item?.[text]) ? (item[text] as unknown[]).map((line) => plainFields(String(line))) : [];
			const lacking = groups.filter((parts) => !lines.some((line) => parts.every((part) => showsField(line, part))));
			if (lacking.length === 0) continue;
			const wanted = lacking.map((parts) => parts.join("") === "" ? "any text" : `"${parts.map((part) => describeExpected(part, args)).join(" ").replaceAll('"', "")}"`);
			failures.push(`${label}: ${name} ${id} has no line with ${list(wanted, 12)}`);
		}
	}
	if (expect.contains || expect.excludes || expect.sameLine || expect.exactAfter || expect.html) {
		if (typeof observed.value !== "string") return [...failures, `${label}: expected text`];
		const text = observed.value;
		const missing = (expect.contains ?? []).filter((part) => !text.includes(part));
		if (missing.length > 0) {
			failures.push(`${label}: required text is missing: ${list(missing.map((part) => describeExpected(part, args)), 12)}`);
		}
		const forbidden = (expect.excludes ?? []).filter((part) => text.includes(part));
		if (forbidden.length > 0) failures.push(`${label}: contains forbidden text: ${list(forbidden.map((part) => JSON.stringify(part)), 5)}`);
		const markup = expect.html ? markupFailures(text, expect.html) : [];
		if (markup.length > 0) failures.push(`${label}: ${list(markup, 5)}`);
		const lines = expect.sameLine || expect.exactAfter ? (expect.html ? htmlLines(text) : text.split(/\r?\n/)).map(plainFields) : [];
		// The title of a card may repeat a label without its value; the acceptance does not read it either.
		const untitled = expect.exactAfter && expect.html ? htmlLines(text.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, "\n")).map(plainFields) : lines;
		for (const [name, value] of expect.exactAfter ?? []) {
			const shown = untitled.flatMap((line) => ` ${line} `.split(` ${plainFields(name)} `).slice(1));
			if (shown.every((rest) => rest.startsWith(value) && !/^[\w.]/.test(rest.slice(value.length)))) continue;
			failures.push(`${label}: the text after "${name}" is not the exact value ${describeExpected(`${name} ${value}`, args).slice(name.length + 1)} as String() prints it`);
		}
		for (const { first, holds, field } of expect.sameLine ?? []) {
			const line = lines.find((shown) => shown.includes(plainFields(first)));
			const lacking = line === undefined ? [first] : holds.filter((part) => !line.includes(plainFields(part)));
			if (lacking.length === 0) continue;
			const name = field ?? describeExpected(first, args);
			failures.push(
				line === undefined
					? `${label}: no line has ${name}`
					: `${label}: the ${expect.html ? "first block element that names" : "line of"} ${name} lacks ${lacking.map((part) => describeExpected(part, args, name)).join(", ")}`,
			);
		}
	}
	if (expect.sameAs !== undefined) {
		const other = all.get(expect.sameAs);
		if (!other?.ok || !isDeepStrictEqual(observed.value, other.value)) failures.push(`${label}: differs from ${expect.sameAs}`);
	}
	if (expect.argumentsUnchanged === true && observed.argumentsUnchanged !== true) failures.push(`${label}: modified its arguments`);
	return failures;
}

/** Host-side verdict over the facts the container reported. */
export function evaluatePodaUnitProbe(
	check: PodaWorkUnitModuleCheck,
	facts: PodaUnitProbeFacts | null | undefined,
): PodaWorkUnitModuleCheckResult {
	const result = (
		conclusive: boolean,
		failures: readonly string[],
		casesPassed = 0,
	): PodaWorkUnitModuleCheckResult =>
		Object.freeze({
			checkId: check.id,
			path: check.path,
			conclusive,
			passed: conclusive && failures.length === 0,
			failures: Object.freeze([...failures]),
			casesPassed,
			casesTotal: check.cases.length,
		});
	if (!facts || facts.probeError) {
		return result(false, [`check could not run: ${facts?.probeError ?? "no result"}`]);
	}
	if (facts.exists !== true) return result(true, [`${check.path} does not exist`]);
	const failures: string[] = [];
	if (facts.suppressed !== false) failures.push("typecheck is switched off by a comment");
	for (const diagnostic of facts.diagnostics ?? ["no typecheck result"]) failures.push(`typecheck ${diagnostic}`);
	const exported = new Map((facts.exports ?? []).map((entry) => [entry.name, entry.kind]));
	for (const required of check.exports) {
		const kind = exported.get(required.name);
		if (kind === undefined) failures.push(`missing export ${required.name}`);
		else if (kind !== required.kind) failures.push(`export ${required.name} is ${kind}, not ${required.kind}`);
	}
	for (const name of facts.imports ?? []) {
		if (!check.allowedImports.includes(name)) failures.push(`import ${name} is outside this unit`);
	}
	for (const name of facts.globals ?? []) failures.push(`uses the global ${name}`);
	for (const module of facts.inherited ?? []) {
		for (const name of module.imports) failures.push(`import ${name} is outside this unit in ${module.path}`);
		for (const name of module.globals) failures.push(`uses the global ${name} in ${module.path}`);
	}
	const observed = new Map((facts.cases ?? []).map((entry) => [entry.id, entry]));
	let casesPassed = 0;
	for (const entry of check.cases) {
		const found = caseFailures(entry, observed.get(entry.id), observed);
		failures.push(...found);
		if (found.length === 0) casesPassed += 1;
	}
	if (check.nodeTest) {
		const { real, withoutModule } = facts.nodeTest ?? { real: null, withoutModule: null };
		if (!real || real.exitCode !== 0 || (real.failed ?? 1) > 0) {
			const named = (real?.failures ?? []).map((failure) => JSON.stringify(failure));
			failures.push(`its tests do not pass${named.length > 0 ? `: ${named.join(", ")}` : ""}`);
		} else if ((real.passed ?? 0) < check.nodeTest.minimumTests) {
			failures.push(`only ${real.passed ?? 0} of at least ${check.nodeTest.minimumTests} tests`);
		}
		// A run that did not finish proves nothing about the tests: it is not their failure.
		if (withoutModule && withoutModule.exitCode === null) {
			return result(false, ["check could not run: the tests without the module did not finish"]);
		}
		if (!withoutModule || withoutModule.exitCode === 0) {
			failures.push(`its tests still pass when ${check.nodeTest.mustFailWithout} does nothing`);
		}
	}
	return result(true, failures, casesPassed);
}

export function validatePodaWorkUnitModuleCheck(check: PodaWorkUnitModuleCheck): string[] {
	const reasons: string[] = [];
	const ids = new Set<string>();
	for (const entry of check.cases) {
		if (ids.has(entry.id)) reasons.push(`${check.id}: duplicate case ${entry.id}`);
		ids.add(entry.id);
		if (Object.keys(entry.expect).length === 0) reasons.push(`${check.id}: case ${entry.id} expects nothing`);
	}
	if (check.cases.length === 0 && !check.nodeTest) reasons.push(`${check.id}: verifies no behaviour`);
	if (check.exports.length === 0 && !check.nodeTest) reasons.push(`${check.id}: requires no export`);
	return reasons;
}

export interface PodaWorkUnitCheckOptions {
	readonly checks: readonly PodaWorkUnitModuleCheck[];
	readonly workspacePath: string;
	/** Read-only dependency tree that holds TypeScript and the Node.js types. */
	readonly dependencySourceDir: string;
	/** Controller-owned directory for the probe and its request. */
	readonly evidenceDir: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
	/**
	 * Where the check runs: a Docker container (the default), or PODA's own Windows sandbox, which needs no Docker. The
	 * sandbox gives the same: the workspace and the dependencies only to read, a folder of its own to write, no
	 * network, limits, and nothing left running.
	 */
	readonly isolation?: "docker" | "poda-sandbox";
	/** Ends the check with the mission: a compilation that never finishes has no limit of its own. */
	readonly signal?: AbortSignal;
}

export async function runPodaWorkUnitModuleChecks(
	options: PodaWorkUnitCheckOptions,
): Promise<PodaWorkUnitModuleCheckResult[]> {
	if (options.checks.length === 0) return [];
	if (options.isolation === "poda-sandbox") return runPodaWorkUnitChecksInSandbox(options);
	const docker = options.docker ?? runDocker;
	const suffix = randomUUID().slice(0, 8);
	const name = `poda-unit-check-${suffix}`;
	const probeDir = join(options.evidenceDir, `probe-${suffix}`);
	const inconclusive = (reason: string): PodaWorkUnitModuleCheckResult[] =>
		options.checks.map((check) => evaluatePodaUnitProbe(check, { id: check.id, probeError: reason }));
	let output: string | null = null;
	let failure: string | null = null;
	const token = randomBytes(16).toString("hex");
	const { signal } = options;
	const removeContainer = (): void => {
		void docker(["rm", "-f", name]).catch(() => undefined);
	};
	signal?.addEventListener("abort", removeContainer, { once: true });
	try {
		mkdirSync(probeDir, { recursive: true });
		writeFileSync(join(probeDir, "probe.cjs"), PODA_UNIT_CHECK_SCRIPT);
		writeFileSync(join(probeDir, "request.json"), JSON.stringify(buildPodaUnitProbeRequest(options.checks)));
		const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
		const created = await docker(
			buildP07HardenedDockerCreateArgs({
				name,
				runId: name,
				imageRef: image.immutableRef,
				mounts: [
					{ source: options.workspacePath, target: "/workspace", readOnly: true },
					{ source: options.dependencySourceDir, target: "/deps/node_modules", readOnly: true },
					{ source: probeDir, target: "/probe", readOnly: true },
				],
				command: ["node", "/probe/probe.cjs"],
				tmpfsSizeMb: 64,
				pidsLimit: 128,
				memoryMb: 1024,
				cpus: 2,
				openStdin: true,
			}),
		);
		if (created.code !== 0) throw new Error(`container create failed: ${created.out.slice(-300)}`);
		signal?.throwIfAborted();
		output = (await docker(["start", "-a", "-i", name], { input: `${token}\n`, maxOut: 32_000_000 })).out;
	} catch (err) {
		failure = err instanceof Error ? err.message : String(err);
	} finally {
		signal?.removeEventListener("abort", removeContainer);
		await docker(["rm", "-f", name]).catch(() => undefined);
	}
	if (signal?.aborted) return inconclusive("cancelled with the mission");
	if (failure !== null || output === null) return inconclusive(failure ?? "no output");
	const marker = `${RESULT_MARKER}:${token}:`;
	const lines = output.split(/\r?\n/).filter((line) => line.startsWith(marker));
	if (lines.length !== 1) return inconclusive(`expected one sealed result, found ${lines.length}`);
	let facts: readonly PodaUnitProbeFacts[];
	try {
		facts = (JSON.parse(lines[0]!.slice(marker.length)) as { checks: readonly PodaUnitProbeFacts[] }).checks;
	} catch {
		return inconclusive("the sealed result is not valid JSON");
	}
	return options.checks.map((check) =>
		evaluatePodaUnitProbe(check, facts.find((entry) => entry.id === check.id)),
	);
}

/** Reads the one sealed result of a probe's output, or says why there is none. */
function sealedFacts(output: string, token: string): readonly PodaUnitProbeFacts[] | string {
	const marker = `${RESULT_MARKER}:${token}:`;
	const lines = output.split(/\r?\n/).filter((line) => line.startsWith(marker));
	if (lines.length !== 1) return `expected one sealed result, found ${lines.length}`;
	try {
		return (JSON.parse(lines[0]!.slice(marker.length)) as { checks: readonly PodaUnitProbeFacts[] }).checks;
	} catch {
		return "the sealed result is not valid JSON";
	}
}

/** The same probe, in PODA's Windows sandbox instead of a container. */
async function runPodaWorkUnitChecksInSandbox(options: PodaWorkUnitCheckOptions): Promise<PodaWorkUnitModuleCheckResult[]> {
	const suffix = randomUUID().slice(0, 8);
	const probeDir = join(options.evidenceDir, `probe-${suffix}`);
	const tmp = join(probeDir, "tmp");
	const inconclusive = (reason: string): PodaWorkUnitModuleCheckResult[] =>
		options.checks.map((check) => evaluatePodaUnitProbe(check, { id: check.id, probeError: reason }));
	const token = randomBytes(16).toString("hex");
	try {
		mkdirSync(tmp, { recursive: true });
		// Node looks for the nearest package.json up the folders, and the sandbox may not read the user's: one here
		// ends the search.
		writeFileSync(join(probeDir, "package.json"), '{"type":"commonjs"}');
		writeFileSync(join(probeDir, "probe.cjs"), PODA_UNIT_CHECK_SCRIPT);
		writeFileSync(join(probeDir, "request.json"), JSON.stringify(buildPodaUnitProbeRequest(options.checks)));
		const ran = await runInPodaSandbox({
			args: [join(probeDir, "probe.cjs")],
			cwd: tmp,
			env: {
				PODA_UNIT_WORKSPACE: options.workspacePath,
				PODA_UNIT_DEPS: options.dependencySourceDir,
				PODA_UNIT_TMP: tmp,
				PODA_UNIT_REQUEST: join(probeDir, "request.json"),
				// The probe's own Node processes need the sandbox's flags too.
				NODE_OPTIONS: SANDBOX_NODE_FLAGS.join(" "),
				PATH: "",
			},
			// No dependencies is no grant: the sandbox refuses an empty folder name.
			readDirs: [options.workspacePath, ...(options.dependencySourceDir ? [options.dependencySourceDir] : []), probeDir],
			writeDirs: [tmp],
			memoryMb: 1024,
			maxProcesses: 128,
			input: `${token}\n`,
			...(options.signal ? { signal: options.signal } : {}),
		});
		if (options.signal?.aborted) return inconclusive("cancelled with the mission");
		if (!ran.cleaned) return inconclusive("the sandbox did not take back what it granted");
		const facts = sealedFacts(ran.stdout, token);
		if (typeof facts === "string") return inconclusive(`${facts}${ran.stderr ? `: ${ran.stderr.slice(0, 600)}` : ""}`);
		return options.checks.map((check) => evaluatePodaUnitProbe(check, facts.find((entry) => entry.id === check.id)));
	} catch (err) {
		return inconclusive(err instanceof Error ? err.message : String(err));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}
