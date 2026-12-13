/**
 * PODA P03.3 — Deterministic Structural Impact Resolver (R0) & R0+R1 Staleness Guard.
 *
 * Resolves symbol definitions, intra-file callers, direct external caller files,
 * direct re-export facades, transitive callers, transitive barrel files, and test
 * usages deterministically with:
 *   - 0 LLM tokens, $0.00 cost
 *   - Explicit provenance, index freshness, engine version, depth, ambiguity counts,
 *     and costs (indexingMs, analysisMs, contextChars)
 *   - Strict boundary enforcement: reads ONLY authorized workspace files inside
 *     `workspacePath` (NEVER hidden verifiers or external ground-truth fixtures)
 *   - Static-analysis epistemic honesty: incomplete or dynamic/ambiguous cases set
 *     `analysisComplete: false` instead of claiming absolute certainty.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type * as tsNamespace from "typescript";
import type { DirectResolverSpec } from "../idu-do.js";

export type StructuralEngineId = "codegraph_cli_json" | "typescript_ast_typechecker";
export type StructuralResolutionMode = "auto" | "codegraph_only" | "ast_only" | "dual_verify";

export interface StructuralImpactRequest {
	workspacePath: string;
	targetSymbol: string;
	targetFileHint?: string | null;
	depth?: number;
	mode?: StructuralResolutionMode;
	/** Optional custom runner for offline tests without spawning external binaries. */
	runCodeGraphCli?: (args: string[], cwd: string) => string;
}

export interface StructuralSymbolDefinition {
	file: string;
	line: number | null;
	kind: string;
}

export interface StructuralIntraFileCallers {
	file: string;
	callers: string[];
}

export interface StructuralAmbiguityReport {
	multipleDefinitions: boolean;
	shadowedSameNameCallsIgnored: number;
	unresolvedDynamicStringRefs: number;
	wildcardOrDynamicExports: string[];
	warnings: string[];
	analysisComplete: boolean;
	certaintyNote: string;
}

export interface StructuralProvenance {
	modeRequested: StructuralResolutionMode;
	enginesRun: StructuralEngineId[];
	primaryEngine: StructuralEngineId;
	codegraphVersion: string | null;
	codegraphIndexPresent: boolean;
	codegraphIndexFresh: boolean | null;
	typescriptVersion: string | null;
	depth: number;
	analyzedFilesCount: number;
	analyzedFilesDigestSha256: string;
	/** Paths skipped/blocked because symlink, NTFS junction, or traversal escaped workspace realpath root. */
	blockedOutOfBoundsPaths: string[];
}

export interface StructuralResolutionCosts {
	indexingMs: number;
	analysisMs: number;
	contextGeneratedChars: number;
	estimatedContextTokensCharsDiv4: number;
	llmTokensUsed: 0;
	additionalSpendUsd: 0;
}

export interface StructuralImpactResult {
	schemaVersion: 1;
	ok: boolean;
	targetSymbol: string;
	definitions: StructuralSymbolDefinition[];
	definitionFiles: string[];
	intraFileCallers: StructuralIntraFileCallers[];
	directExternalCallerFiles: string[];
	directReexporterFiles: string[];
	transitiveCallerFiles: string[];
	transitiveBarrelFiles: string[];
	transitiveAffectedFiles: string[];
	testFilesUsingSymbol: string[];
	ambiguities: StructuralAmbiguityReport;
	provenance: StructuralProvenance;
	costs: StructuralResolutionCosts;
	compactContextArtifact: string;
}

const CODE_EXTENSIONS = new Set([".mjs", ".js", ".ts", ".mts", ".cts"]);
const EXCLUDED_DIRS = new Set(["node_modules", ".git", ".codegraph", "dist", "build"]);

function normRelPath(workspaceRoot: string, absPath: string): string {
	return relative(workspaceRoot, absPath).split(sep).join("/");
}

function isSubpath(parentAbs: string, candidateAbs: string): boolean {
	const rel = relative(parentAbs, candidateAbs);
	return rel === "" || (!rel.startsWith("..") && !rel.includes(`..${sep}`) && !resolve(rel).startsWith(sep));
}

function isForbiddenVerifierPath(relPath: string): boolean {
	const norm = relPath.toLowerCase();
	return (
		norm.includes("verif-") ||
		norm.includes("hidden-f") ||
		norm.includes("hidden_") ||
		norm.includes("corpus-and-verifiers") ||
		norm.includes("f2v2-corpus-and-verifiers")
	);
}

export function isWithinWorkspaceRealBoundary(workspaceRealRoot: string, candidatePath: string): boolean {
	try {
		const candReal = realpathSync(candidatePath);
		const normRoot = workspaceRealRoot.toLowerCase();
		const normCand = candReal.toLowerCase();
		if (process.platform === "win32") {
			return normCand === normRoot || normCand.startsWith(`${normRoot}${sep}`);
		}
		return isSubpath(workspaceRealRoot, candReal);
	} catch {
		return false;
	}
}

export function scanAuthorizedWorkspaceSourceFiles(workspacePath: string): {
	files: string[];
	blockedOutOfBoundsPaths: string[];
} {
	const rootAbs = resolve(workspacePath);
	if (!existsSync(rootAbs)) return { files: [], blockedOutOfBoundsPaths: [] };
	const rootReal = realpathSync(rootAbs);
	const files: string[] = [];
	const blocked: string[] = [];
	const visitedRealDirs = new Set<string>([rootReal.toLowerCase()]);

	const visit = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			if (EXCLUDED_DIRS.has(ent.name)) continue;
			const full = resolve(dir, ent.name);
			if (!isSubpath(rootAbs, full)) {
				blocked.push(full);
				continue;
			}
			let st;
			let targetReal: string;
			try {
				st = lstatSync(full);
				targetReal = realpathSync(full);
			} catch {
				blocked.push(normRelPath(rootAbs, full));
				continue;
			}
			if (!isWithinWorkspaceRealBoundary(rootReal, targetReal)) {
				blocked.push(`${normRelPath(rootAbs, full)} (escaped realpath via ${st.isSymbolicLink() ? "symlink" : "junction"})`);
				continue;
			}
			// Reject symbolic links / NTFS directory junctions pointing anywhere outside OR creating cycles,
			// and conservatively skip symlinked directories/files pointing even internally unless strictly safe.
			if (st.isSymbolicLink()) {
				blocked.push(`${normRelPath(rootAbs, full)} (symbolic_link_or_junction_rejected)`);
				continue;
			}
			if (ent.isDirectory() || st.isDirectory()) {
				const dirKey = targetReal.toLowerCase();
				if (visitedRealDirs.has(dirKey)) continue;
				visitedRealDirs.add(dirKey);
				visit(full);
			} else if (CODE_EXTENSIONS.has(extname(ent.name).toLowerCase())) {
				const rel = normRelPath(rootAbs, full);
				if (isForbiddenVerifierPath(rel)) continue;
				files.push(full);
			}
		}
	};
	visit(rootAbs);
	return { files: files.sort(), blockedOutOfBoundsPaths: blocked.sort() };
}

export function listAuthorizedWorkspaceSourceFiles(workspacePath: string): string[] {
	return scanAuthorizedWorkspaceSourceFiles(workspacePath).files;
}

/**
 * Computes deterministic content SHA-256 across all authorized workspace source files.
 * Changes even when edits happen within the same filesystem timestamp tick.
 */
export function computeAuthorizedSourcesDigest(workspacePath: string): {
	digestSha256: string;
	filesCount: number;
	relPaths: string[];
} {
	const rootAbs = resolve(workspacePath);
	const absFiles = listAuthorizedWorkspaceSourceFiles(rootAbs);
	const hash = createHash("sha256");
	const relPaths: string[] = [];
	for (const abs of absFiles) {
		const rel = normRelPath(rootAbs, abs);
		relPaths.push(rel);
		hash.update(`${rel}\0`);
		hash.update(readFileSync(abs));
		hash.update("\0");
	}
	return {
		digestSha256: hash.digest("hex"),
		filesCount: absFiles.length,
		relPaths,
	};
}

export function isStructuralImpactArtifactFresh(
	workspacePath: string,
	artifact: StructuralImpactResult,
): { fresh: boolean; reason: string | null } {
	const current = computeAuthorizedSourcesDigest(workspacePath);
	if (current.digestSha256 !== artifact.provenance.analyzedFilesDigestSha256) {
		return {
			fresh: false,
			reason: `Workspace source digest changed (${artifact.provenance.analyzedFilesDigestSha256.slice(0, 12)} -> ${current.digestSha256.slice(0, 12)}).`,
		};
	}
	return { fresh: true, reason: null };
}

function defaultExecCodeGraph(args: string[], cwd: string): string {
	const cmd = process.platform === "win32" ? "cmd.exe" : "codegraph";
	const finalArgs = process.platform === "win32" ? ["/c", "codegraph", ...args] : args;
	return execFileSync(cmd, finalArgs, { cwd, encoding: "utf8", timeout: 10_000 });
}

interface InternalEngineResult {
	ok: boolean;
	engine: StructuralEngineId;
	codegraphVersion: string | null;
	codegraphIndexPresent: boolean;
	codegraphIndexFresh: boolean | null;
	typescriptVersion: string | null;
	definitions: StructuralSymbolDefinition[];
	definitionFiles: string[];
	intraFileCallers: StructuralIntraFileCallers[];
	directExternalCallerFiles: string[];
	directReexporterFiles: string[];
	transitiveCallerFiles: string[];
	transitiveBarrelFiles: string[];
	testFilesUsingSymbol: string[];
	shadowedSameNameCallsIgnored: number;
	unresolvedDynamicStringRefs: number;
	wildcardOrDynamicExports: string[];
	warnings: string[];
	analysisComplete: boolean;
	indexingMs: number;
}

function loadTypeScriptModule(): typeof tsNamespace | null {
	try {
		const req = createRequire(import.meta.url);
		return req("typescript") as typeof tsNamespace;
	} catch {
		return null;
	}
}

function resolveImportTargetAbs(fromAbs: string, specifier: string, absFileSet: Set<string>): string | null {
	if (!specifier.startsWith(".")) return null;
	const direct = resolve(dirname(fromAbs), specifier);
	if (absFileSet.has(direct)) return direct;
	for (const ext of [".mjs", ".js", ".ts", ".mts", ".cts"]) {
		const cand = `${direct}${ext}`;
		if (absFileSet.has(cand)) return cand;
	}
	return null;
}

function runTypeScriptAstEngine(
	workspacePath: string,
	targetSymbol: string,
	targetFileHint: string | null,
): InternalEngineResult {
	const ts = loadTypeScriptModule();
	if (!ts) {
		return {
			ok: false,
			engine: "typescript_ast_typechecker",
			codegraphVersion: null,
			codegraphIndexPresent: false,
			codegraphIndexFresh: null,
			typescriptVersion: null,
			definitions: [],
			definitionFiles: [],
			intraFileCallers: [],
			directExternalCallerFiles: [],
			directReexporterFiles: [],
			transitiveCallerFiles: [],
			transitiveBarrelFiles: [],
			testFilesUsingSymbol: [],
			shadowedSameNameCallsIgnored: 0,
			unresolvedDynamicStringRefs: 0,
			wildcardOrDynamicExports: [],
			warnings: ["TypeScript compiler package unavailable at runtime."],
			analysisComplete: false,
			indexingMs: 0,
		};
	}

	const rootAbs = resolve(workspacePath);
	const rootReal = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
	const { files: absFiles, blockedOutOfBoundsPaths } = scanAuthorizedWorkspaceSourceFiles(rootAbs);
	const absFileSet = new Set(absFiles);
	const compilerOpts: tsNamespace.CompilerOptions = {
		allowJs: true,
		checkJs: false,
		target: ts.ScriptTarget.ESNext,
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
		noEmit: true,
	};
	const baseHost = ts.createCompilerHost(compilerOpts);
	const isAllowedHostPath = (fileName: string): boolean => {
		const res = resolve(fileName);
		return absFileSet.has(res) && isWithinWorkspaceRealBoundary(rootReal, res);
	};
	const host: tsNamespace.CompilerHost = {
		...baseHost,
		fileExists: (fileName) => isAllowedHostPath(fileName) && baseHost.fileExists(fileName),
		readFile: (fileName) => (isAllowedHostPath(fileName) ? baseHost.readFile(fileName) : undefined),
		getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
			if (!isAllowedHostPath(fileName)) return undefined;
			return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
		},
	};
	const program = ts.createProgram(absFiles, compilerOpts, host);
	const checker = program.getTypeChecker();

	const definitionSymbols = new Set<tsNamespace.Symbol>();
	const definitionFiles = new Set<string>();
	const definitions: StructuralSymbolDefinition[] = [];
	const wildcardOrDynamicExports: string[] = [];
	const blockedNoteWarnings =
		blockedOutOfBoundsPaths.length > 0
			? [`Blocked ${blockedOutOfBoundsPaths.length} out-of-bounds/symlink/junction path(s).`]
			: [];

	for (const sf of program.getSourceFiles()) {
		const abs = resolve(sf.fileName);
		if (!absFileSet.has(abs)) continue;
		const rel = normRelPath(rootAbs, abs);
		const modSym = checker.getSymbolAtLocation(sf);
		if (!modSym) continue;
		const exportsList = checker.getExportsOfModule(modSym);
		for (const exp of exportsList) {
			const resolvedSym = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
			if (exp.getName() !== targetSymbol) continue;
			if (targetFileHint && rel !== targetFileHint) continue;
			for (const decl of resolvedSym.declarations ?? []) {
				const declFile = resolve(decl.getSourceFile().fileName);
				if (declFile === abs) {
					definitionSymbols.add(resolvedSym);
					definitionFiles.add(rel);
					const startLine =
						sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1;
					definitions.push({ file: rel, line: startLine, kind: "declaration" });
				}
			}
		}
	}

	const moduleImporters = new Map<string, Set<string>>();
	const fileRecords = new Map<
		string,
		{
			abs: string;
			file: string;
			isDefinitionFile: boolean;
			hasAnyCallExpression: boolean;
			importsTargetDirectly: boolean;
			reexportsTargetDirectly: boolean;
			callsTargetExternally: boolean;
			intraFileCallers: Set<string>;
			shadowedSameNameRefs: number;
			unresolvedDynamicStringRefs: number;
		}
	>();

	for (const sf of program.getSourceFiles()) {
		const abs = resolve(sf.fileName);
		if (!absFileSet.has(abs)) continue;
		const rel = normRelPath(rootAbs, abs);
		const rec = {
			abs,
			file: rel,
			isDefinitionFile: definitionFiles.has(rel),
			hasAnyCallExpression: false,
			importsTargetDirectly: false,
			reexportsTargetDirectly: false,
			callsTargetExternally: false,
			intraFileCallers: new Set<string>(),
			shadowedSameNameRefs: 0,
			unresolvedDynamicStringRefs: 0,
		};

		const visit = (node: tsNamespace.Node, currentFnName: string) => {
			let fnName = currentFnName;
			if (ts.isFunctionDeclaration(node) && node.name) {
				fnName = node.name.text;
			} else if (
				ts.isVariableDeclaration(node) &&
				ts.isIdentifier(node.name) &&
				node.initializer &&
				(ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
			) {
				fnName = node.name.text;
			}

			if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
				const targetAbs = resolveImportTargetAbs(abs, node.moduleSpecifier.text, absFileSet);
				if (targetAbs) {
					if (!moduleImporters.has(targetAbs)) moduleImporters.set(targetAbs, new Set());
					moduleImporters.get(targetAbs)!.add(abs);
				}
				const clause = node.importClause;
				if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
					for (const spec of clause.namedBindings.elements) {
						const localSym = checker.getSymbolAtLocation(spec.name);
						const aliased =
							localSym && localSym.flags & ts.SymbolFlags.Alias
								? checker.getAliasedSymbol(localSym)
								: localSym;
						if (aliased && definitionSymbols.has(aliased)) {
							rec.importsTargetDirectly = true;
						}
					}
				}
				if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
					const nsTarget = resolveImportTargetAbs(abs, node.moduleSpecifier.text, absFileSet);
					if (nsTarget && definitionFiles.has(normRelPath(rootAbs, nsTarget))) {
						rec.importsTargetDirectly = true;
					}
				}
			}

			if (ts.isExportDeclaration(node)) {
				if (!node.exportClause) {
					wildcardOrDynamicExports.push(rel);
				}
				if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
					const targetAbs = resolveImportTargetAbs(abs, node.moduleSpecifier.text, absFileSet);
					if (targetAbs) {
						if (!moduleImporters.has(targetAbs)) moduleImporters.set(targetAbs, new Set());
						moduleImporters.get(targetAbs)!.add(abs);
					}
					if (node.exportClause && ts.isNamedExports(node.exportClause)) {
						for (const spec of node.exportClause.elements) {
							const sym = checker.getSymbolAtLocation(spec.propertyName ?? spec.name);
							const aliased =
								sym && sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
							if (aliased && definitionSymbols.has(aliased)) {
								rec.reexportsTargetDirectly = true;
							}
						}
					}
				}
			}

			if (ts.isCallExpression(node)) {
				rec.hasAnyCallExpression = true;
				let calleeSym = checker.getSymbolAtLocation(node.expression);
				if (!calleeSym && ts.isPropertyAccessExpression(node.expression)) {
					calleeSym = checker.getSymbolAtLocation(node.expression.name);
				}
				if (calleeSym && calleeSym.flags & ts.SymbolFlags.Alias) {
					calleeSym = checker.getAliasedSymbol(calleeSym);
				}
				if (calleeSym && definitionSymbols.has(calleeSym)) {
					if (rec.isDefinitionFile) {
						rec.intraFileCallers.add(fnName);
					} else {
						rec.callsTargetExternally = true;
					}
				} else if (ts.isIdentifier(node.expression) && node.expression.text === targetSymbol) {
					rec.shadowedSameNameRefs += 1;
				} else if (
					ts.isPropertyAccessExpression(node.expression) &&
					node.expression.name.text === targetSymbol
				) {
					rec.shadowedSameNameRefs += 1;
				} else if (
					ts.isElementAccessExpression(node.expression) &&
					ts.isStringLiteral(node.expression.argumentExpression) &&
					node.expression.argumentExpression.text === targetSymbol
				) {
					rec.unresolvedDynamicStringRefs += 1;
				}
			}

			ts.forEachChild(node, (child) => visit(child, fnName));
		};

		visit(sf, "<module>");
		fileRecords.set(abs, rec);
	}

	const directExternalCallerAbs = new Set<string>();
	const directReexporterAbs = new Set<string>();
	const testFilesUsingSymbol: string[] = [];

	for (const [abs, rec] of fileRecords.entries()) {
		if (rec.file.startsWith("test/")) {
			if (rec.importsTargetDirectly || rec.callsTargetExternally) {
				testFilesUsingSymbol.push(rec.file);
			}
			continue;
		}
		if (!rec.file.startsWith("src/") || rec.isDefinitionFile) continue;
		if (rec.callsTargetExternally) {
			directExternalCallerAbs.add(abs);
		} else if (rec.reexportsTargetDirectly) {
			directReexporterAbs.add(abs);
		}
	}

	const queue = [...directExternalCallerAbs, ...directReexporterAbs];
	const visited = new Set(queue);
	const transitiveCallerFiles: string[] = [];
	const transitiveBarrelFiles: string[] = [];

	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const impAbs of moduleImporters.get(cur) ?? []) {
			const impRec = fileRecords.get(impAbs);
			if (!impRec || !impRec.file.startsWith("src/") || impRec.isDefinitionFile) continue;
			if (!visited.has(impAbs)) {
				visited.add(impAbs);
				queue.push(impAbs);
				if (!impRec.importsTargetDirectly && !impRec.callsTargetExternally) {
					if (impRec.hasAnyCallExpression) {
						transitiveCallerFiles.push(impRec.file);
					} else {
						transitiveBarrelFiles.push(impRec.file);
					}
				}
			}
		}
	}

	const shadowedCount = [...fileRecords.values()].reduce((s, r) => s + r.shadowedSameNameRefs, 0);
	const dynCount = [...fileRecords.values()].reduce((s, r) => s + r.unresolvedDynamicStringRefs, 0);
	const warnings: string[] = [];
	if (definitionFiles.size > 1) {
		warnings.push(`Multiple definitions found for "${targetSymbol}": ${[...definitionFiles].join(", ")}.`);
	}
	if (dynCount > 0) {
		warnings.push(`${dynCount} unresolved dynamic bracket invocation(s) referencing "${targetSymbol}".`);
	}
	if (wildcardOrDynamicExports.length > 0) {
		warnings.push(`Wildcard export(s) (` + "`export *`" + `) present in: ${wildcardOrDynamicExports.join(", ")}.`);
	}
	warnings.push(...blockedNoteWarnings);

	return {
		ok: definitionFiles.size > 0,
		engine: "typescript_ast_typechecker",
		codegraphVersion: null,
		codegraphIndexPresent: false,
		codegraphIndexFresh: null,
		typescriptVersion: ts.version,
		definitions: definitions.sort((a, b) => a.file.localeCompare(b.file)),
		definitionFiles: [...definitionFiles].sort(),
		intraFileCallers: [...fileRecords.values()]
			.filter((r) => r.intraFileCallers.size > 0)
			.map((r) => ({ file: r.file, callers: [...r.intraFileCallers].sort() }))
			.sort((a, b) => a.file.localeCompare(b.file)),
		directExternalCallerFiles: [...directExternalCallerAbs].map((a) => fileRecords.get(a)!.file).sort(),
		directReexporterFiles: [...directReexporterAbs].map((a) => fileRecords.get(a)!.file).sort(),
		transitiveCallerFiles: transitiveCallerFiles.sort(),
		transitiveBarrelFiles: transitiveBarrelFiles.sort(),
		testFilesUsingSymbol: testFilesUsingSymbol.sort(),
		shadowedSameNameCallsIgnored: shadowedCount,
		unresolvedDynamicStringRefs: dynCount,
		wildcardOrDynamicExports: [...new Set(wildcardOrDynamicExports)].sort(),
		warnings,
		analysisComplete: definitionFiles.size > 0 && dynCount === 0 && wildcardOrDynamicExports.length === 0,
		indexingMs: 0,
	};
}

interface CodeGraphStatusJson {
	initialized?: boolean;
	version?: string;
	rebuildInProgress?: boolean;
	worktreeMismatch?: unknown;
	pendingChanges?: {
		added?: number;
		modified?: number;
		removed?: number;
	};
	index?: {
		state?: string;
		filesNeedingReindex?: number;
		filesWithParseErrors?: number;
	};
}

interface CodeGraphCallersJson {
	symbol?: string;
	ambiguous?: boolean;
	changedOnDisk?: string[];
	targets?: Array<{ name?: string; kind?: string; filePath?: string; startLine?: number }>;
	definitions?: Array<{
		definition?: { name?: string; kind?: string; filePath?: string; startLine?: number };
		callers?: Array<{
			name?: string;
			kind?: string;
			filePath?: string;
			relationships?: string[];
		}>;
	}>;
}

interface CodeGraphImpactJson {
	ambiguous?: boolean;
	affected?: Array<{ name?: string; kind?: string; filePath?: string; startLine?: number }>;
	definitions?: Array<{
		edges?: Array<{ source?: string; target?: string; kind?: string }>;
	}>;
}

function runCodeGraphCliEngine(
	workspacePath: string,
	targetSymbol: string,
	targetFileHint: string | null,
	depth: number,
	execFn: (args: string[], cwd: string) => string,
): InternalEngineResult {
	const rootAbs = resolve(workspacePath);
	const rootReal = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
	const cgDir = join(rootAbs, ".codegraph");
	const dbPath = join(cgDir, "codegraph.db");
	const indexPresent =
		existsSync(dbPath) &&
		isWithinWorkspaceRealBoundary(rootReal, cgDir) &&
		isWithinWorkspaceRealBoundary(rootReal, dbPath);
	const emptyFail = (warning: string, version: string | null = null, fresh: boolean | null = null): InternalEngineResult => ({
		ok: false,
		engine: "codegraph_cli_json",
		codegraphVersion: version,
		codegraphIndexPresent: indexPresent,
		codegraphIndexFresh: fresh,
		typescriptVersion: null,
		definitions: [],
		definitionFiles: [],
		intraFileCallers: [],
		directExternalCallerFiles: [],
		directReexporterFiles: [],
		transitiveCallerFiles: [],
		transitiveBarrelFiles: [],
		testFilesUsingSymbol: [],
		shadowedSameNameCallsIgnored: 0,
		unresolvedDynamicStringRefs: 0,
		wildcardOrDynamicExports: [],
		warnings: [warning],
		analysisComplete: false,
		indexingMs: 0,
	});

	if (!indexPresent) {
		return emptyFail("No .codegraph/codegraph.db index present in workspace.");
	}

	let cgVersion: string | null = null;
	let indexFresh: boolean | null = null;
	let statusWarning: string | null = null;
	try {
		cgVersion = execFn(["--version"], rootAbs).trim() || null;
		// CodeGraph 1.6.7 `status` takes `[path]` positionally (`--path` is rejected as an unknown option).
		const statusOut = execFn(["status", "--json", rootAbs], rootAbs);
		const trimmed = statusOut.replace(/^\uFEFF/, "").trim();
		if (trimmed.startsWith("{")) {
			try {
				const stJson = JSON.parse(trimmed) as CodeGraphStatusJson;
				if (!cgVersion && typeof stJson.version === "string" && stJson.version) {
					cgVersion = stJson.version;
				}
				const pendingCount =
					(stJson.pendingChanges?.added ?? 0) +
					(stJson.pendingChanges?.modified ?? 0) +
					(stJson.pendingChanges?.removed ?? 0);
				const needingReindex = stJson.index?.filesNeedingReindex ?? 0;
				const parseErrors = stJson.index?.filesWithParseErrors ?? 0;
				if (stJson.initialized !== true || stJson.rebuildInProgress === true || stJson.worktreeMismatch != null) {
					indexFresh = false;
					statusWarning = "CodeGraph index uninitialized, rebuilding, or mismatched worktree.";
				} else if (stJson.index?.state && stJson.index.state !== "complete") {
					indexFresh = false;
					statusWarning = `CodeGraph index state is "${stJson.index.state}" (incomplete).`;
				} else if (pendingCount > 0 || needingReindex > 0 || parseErrors > 0) {
					indexFresh = false;
					statusWarning = `CodeGraph index is stale (pendingChanges=${pendingCount}, filesNeedingReindex=${needingReindex}, parseErrors=${parseErrors}).`;
				} else {
					indexFresh = true;
				}
			} catch {
				return emptyFail("Invalid JSON from CodeGraph status --json.", cgVersion, null);
			}
		} else {
			if (/up to date/i.test(statusOut)) indexFresh = true;
			else if (/stale|outdated/i.test(statusOut)) {
				indexFresh = false;
				statusWarning = "CodeGraph index reported as stale.";
			}
		}
	} catch (err) {
		return emptyFail(`CodeGraph CLI status check failed: ${err instanceof Error ? err.message : String(err)}`, cgVersion, indexFresh);
	}

	if (targetFileHint) {
		const hintAbs = resolve(rootAbs, targetFileHint);
		if (!isSubpath(rootAbs, hintAbs) || (existsSync(hintAbs) && !isWithinWorkspaceRealBoundary(rootReal, hintAbs))) {
			return emptyFail(`Rejected out-of-bounds targetFileHint: "${targetFileHint}".`, cgVersion, indexFresh);
		}
	}
	const fileArgs = targetFileHint ? ["--file", targetFileHint] : [];
	let callersRaw = "";
	let impactRaw = "";
	try {
		callersRaw = execFn(["callers", targetSymbol, "--path", rootAbs, ...fileArgs, "--json"], rootAbs);
		impactRaw = execFn(["impact", targetSymbol, "--path", rootAbs, ...fileArgs, "--depth", String(depth), "--json"], rootAbs);
	} catch (err) {
		return emptyFail(`CodeGraph CLI query failed: ${err instanceof Error ? err.message : String(err)}`, cgVersion, indexFresh);
	}

	let callersJson: CodeGraphCallersJson;
	let impactJson: CodeGraphImpactJson;
	try {
		callersJson = JSON.parse(callersRaw.replace(/^\uFEFF/, "")) as CodeGraphCallersJson;
		impactJson = JSON.parse(impactRaw.replace(/^\uFEFF/, "")) as CodeGraphImpactJson;
	} catch (err) {
		return emptyFail(`Invalid JSON from CodeGraph CLI: ${err instanceof Error ? err.message : String(err)}`, cgVersion, indexFresh);
	}

	const definitions: StructuralSymbolDefinition[] = [];
	const defFilesSet = new Set<string>();
	const intraByFile = new Map<string, Set<string>>();
	const directExternalSet = new Set<string>();
	const directReexpOrImportOnlySet = new Set<string>();
	const testSet = new Set<string>();
	const warnings: string[] = statusWarning ? [statusWarning] : [];
	if (Array.isArray(callersJson.changedOnDisk) && callersJson.changedOnDisk.length > 0) {
		indexFresh = false;
		warnings.push(`CodeGraph callers reported changed files on disk since indexing: ${callersJson.changedOnDisk.join(", ")}`);
	}

	for (const defBlock of callersJson.definitions ?? []) {
		const defFile = (defBlock.definition?.filePath ?? "").replace(/\\/g, "/");
		if (defFile) {
			defFilesSet.add(defFile);
			definitions.push({
				file: defFile,
				line: typeof defBlock.definition?.startLine === "number" ? defBlock.definition.startLine : null,
				kind: defBlock.definition?.kind ?? "symbol",
			});
		}
	}

	for (const defBlock of callersJson.definitions ?? []) {
		for (const c of defBlock.callers ?? []) {
			const fp = (c.filePath ?? "").replace(/\\/g, "/");
			if (!fp) continue;
			const rels = c.relationships ?? [];
			const hasCall = rels.includes("calls") || (c.kind === "function" || c.kind === "method");
			if (fp.startsWith("test/")) {
				testSet.add(fp);
				continue;
			}
			if (defFilesSet.has(fp)) {
				if (hasCall && c.name && c.name !== targetSymbol) {
					if (!intraByFile.has(fp)) intraByFile.set(fp, new Set());
					intraByFile.get(fp)!.add(c.name);
				}
				continue;
			}
			if (!fp.startsWith("src/")) continue;
			if (hasCall) {
				directExternalSet.add(fp);
				directReexpOrImportOnlySet.delete(fp);
			} else if (!directExternalSet.has(fp)) {
				directReexpOrImportOnlySet.add(fp);
			}
		}
	}

	// Re-check direct imports without calls: distinguish true re-exporters from plain callers cleanly
	const directReexporterFiles: string[] = [];
	for (const fp of [...directReexpOrImportOnlySet].sort()) {
		const abs = resolve(rootAbs, fp);
		if (
			existsSync(abs) &&
			isWithinWorkspaceRealBoundary(rootReal, abs) &&
			/\bexport\b/.test(readFileSync(abs, "utf8"))
		) {
			directReexporterFiles.push(fp);
		}
	}

	const transitiveCallers: string[] = [];
	const transitiveBarrels: string[] = [];
	for (const aff of impactJson.affected ?? []) {
		const fp = (aff.filePath ?? "").replace(/\\/g, "/");
		if (!fp) continue;
		if (fp.startsWith("test/")) {
			testSet.add(fp);
			continue;
		}
		if (!fp.startsWith("src/") || defFilesSet.has(fp) || directExternalSet.has(fp) || directReexporterFiles.includes(fp)) {
			continue;
		}
		if (aff.kind === "function" || aff.kind === "method") {
			if (!transitiveCallers.includes(fp)) transitiveCallers.push(fp);
		} else if (aff.kind === "file") {
			const abs = resolve(rootAbs, fp);
			if (!existsSync(abs) || !isWithinWorkspaceRealBoundary(rootReal, abs)) continue;
			const srcText = readFileSync(abs, "utf8");
			const isPureExport = /\bexport\b/.test(srcText) && !/[A-Za-z0-9_$]\s*\(/.test(srcText.replace(/\/\/.*$/gm, ""));
			if (isPureExport) {
				if (!transitiveBarrels.includes(fp) && !transitiveCallers.includes(fp)) transitiveBarrels.push(fp);
			} else if (!transitiveCallers.includes(fp) && !transitiveBarrels.includes(fp)) {
				transitiveCallers.push(fp);
			}
		}
	}

	// Reconcile files listed both as function and file in impact output
	const filteredBarrels = transitiveBarrels.filter((b) => !transitiveCallers.includes(b));

	if (callersJson.ambiguous || defFilesSet.size > 1) {
		warnings.push(`CodeGraph flagged multiple definitions for "${targetSymbol}" (${[...defFilesSet].join(", ")}).`);
	}
	if (indexFresh === false && warnings.length === 0) {
		warnings.push("CodeGraph index reported as stale.");
	}

	return {
		ok: defFilesSet.size > 0,
		engine: "codegraph_cli_json",
		codegraphVersion: cgVersion,
		codegraphIndexPresent: indexPresent,
		codegraphIndexFresh: indexFresh,
		typescriptVersion: null,
		definitions: definitions.sort((a, b) => a.file.localeCompare(b.file)),
		definitionFiles: [...defFilesSet].sort(),
		intraFileCallers: [...intraByFile.entries()]
			.map(([file, set]) => ({ file, callers: [...set].sort() }))
			.sort((a, b) => a.file.localeCompare(b.file)),
		directExternalCallerFiles: [...directExternalSet].sort(),
		directReexporterFiles: directReexporterFiles.sort(),
		transitiveCallerFiles: transitiveCallers.sort(),
		transitiveBarrelFiles: filteredBarrels.sort(),
		testFilesUsingSymbol: [...testSet].sort(),
		shadowedSameNameCallsIgnored: Math.max(0, (callersJson.targets?.length ?? 1) - 1),
		unresolvedDynamicStringRefs: 0,
		wildcardOrDynamicExports: [],
		warnings,
		analysisComplete: defFilesSet.size > 0 && indexFresh !== false && !callersJson.ambiguous,
		indexingMs: 0,
	};
}

export function formatStructuralImpactBrief(res: Omit<StructuralImpactResult, "compactContextArtifact">): string {
	const lines = [
		`[PODA R0 STRUCTURAL_IMPACT symbol=${res.targetSymbol} engine=${res.provenance.primaryEngine} digest=${res.provenance.analyzedFilesDigestSha256.slice(0, 12)}]`,
		`definitionFiles (do NOT treat as external direct callers): ${JSON.stringify(res.definitionFiles)}`,
		`intraFileCallers: ${JSON.stringify(res.intraFileCallers)}`,
		`directExternalCallerFiles: ${JSON.stringify(res.directExternalCallerFiles)}`,
		`directReexporterFiles: ${JSON.stringify(res.directReexporterFiles)}`,
		`transitiveCallerFiles: ${JSON.stringify(res.transitiveCallerFiles)}`,
		`transitiveBarrelFiles: ${JSON.stringify(res.transitiveBarrelFiles)}`,
		`testFilesUsingSymbol: ${JSON.stringify(res.testFilesUsingSymbol)}`,
		`analysisComplete=${res.ambiguities.analysisComplete} | shadowedIgnored=${res.ambiguities.shadowedSameNameCallsIgnored} | dynamicRefs=${res.ambiguities.unresolvedDynamicStringRefs}`,
	];
	if (res.ambiguities.warnings.length > 0) {
		lines.push(`warnings: ${res.ambiguities.warnings.join(" ; ")}`);
	}
	return lines.join("\n");
}

/**
 * Resolves symbol impact deterministically (0 LLM tokens, $0.00).
 * Keeps CodeGraph JSON + TypeScript AST distinct without making dual verification mandatory.
 */
export function resolveStructuralImpact(request: StructuralImpactRequest): StructuralImpactResult {
	const tStart = Date.now();
	const mode = request.mode ?? "auto";
	const depth = request.depth ?? 4;
	const targetFileHint = request.targetFileHint ?? null;
	const execFn = request.runCodeGraphCli ?? defaultExecCodeGraph;
	const scanMeta = scanAuthorizedWorkspaceSourceFiles(request.workspacePath);
	const digestInfo = computeAuthorizedSourcesDigest(request.workspacePath);

	const enginesRun: StructuralEngineId[] = [];
	let cgRes: InternalEngineResult | null = null;
	let astRes: InternalEngineResult | null = null;

	if (targetFileHint) {
		const rootAbs = resolve(request.workspacePath);
		const rootReal = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
		const hintAbs = resolve(rootAbs, targetFileHint);
		if (!isSubpath(rootAbs, hintAbs) || (existsSync(hintAbs) && !isWithinWorkspaceRealBoundary(rootReal, hintAbs))) {
			throw new Error(`Rejected out-of-bounds targetFileHint outside workspace boundary: "${targetFileHint}"`);
		}
	}

	if (mode === "codegraph_only" || mode === "auto" || mode === "dual_verify") {
		cgRes = runCodeGraphCliEngine(request.workspacePath, request.targetSymbol, targetFileHint, depth, execFn);
		if (cgRes.codegraphIndexPresent || mode === "codegraph_only") {
			enginesRun.push("codegraph_cli_json");
		}
	}

	const needAst =
		mode === "ast_only" ||
		mode === "dual_verify" ||
		(mode === "auto" && (!cgRes || !cgRes.ok || cgRes.codegraphIndexFresh === false || cgRes.warnings.length > 0));

	if (needAst) {
		astRes = runTypeScriptAstEngine(request.workspacePath, request.targetSymbol, targetFileHint);
		enginesRun.push("typescript_ast_typechecker");
	}

	const primary: InternalEngineResult =
		mode === "codegraph_only"
			? cgRes!
			: mode === "ast_only"
				? astRes!
				: astRes && astRes.ok
					? astRes
					: cgRes!;

	const allWarnings = [
		...(scanMeta.blockedOutOfBoundsPaths.length > 0
			? [
					`Blocked ${scanMeta.blockedOutOfBoundsPaths.length} out-of-bounds or symlink/junction path(s): ${scanMeta.blockedOutOfBoundsPaths.join(", ")}`,
				]
			: []),
		...(cgRes?.warnings ?? []),
		...(astRes?.warnings ?? []),
	];
	if (mode === "dual_verify" && cgRes?.ok && astRes?.ok) {
		const diffDirect =
			JSON.stringify(cgRes.directExternalCallerFiles) !== JSON.stringify(astRes.directExternalCallerFiles);
		const cgTrans = [...new Set([...cgRes.transitiveCallerFiles, ...cgRes.transitiveBarrelFiles])].sort();
		const astTrans = [...new Set([...astRes.transitiveCallerFiles, ...astRes.transitiveBarrelFiles])].sort();
		if (diffDirect || JSON.stringify(cgTrans) !== JSON.stringify(astTrans)) {
			allWarnings.push("Discrepancy detected between CodeGraph CLI JSON and TypeScript AST engines.");
		}
	}

	const dedupWarnings = [...new Set(allWarnings)];
	const transitiveAffectedFiles = [
		...new Set([...primary.transitiveCallerFiles, ...primary.transitiveBarrelFiles]),
	].sort();
	const analysisMs = Date.now() - tStart;

	const partial: Omit<StructuralImpactResult, "compactContextArtifact" | "costs"> = {
		schemaVersion: 1,
		ok: primary.ok,
		targetSymbol: request.targetSymbol,
		definitions: primary.definitions,
		definitionFiles: primary.definitionFiles,
		intraFileCallers: primary.intraFileCallers,
		directExternalCallerFiles: primary.directExternalCallerFiles,
		directReexporterFiles: primary.directReexporterFiles,
		transitiveCallerFiles: primary.transitiveCallerFiles,
		transitiveBarrelFiles: primary.transitiveBarrelFiles,
		transitiveAffectedFiles,
		testFilesUsingSymbol: primary.testFilesUsingSymbol,
		ambiguities: {
			multipleDefinitions: primary.definitionFiles.length > 1 || Boolean(cgRes && cgRes.definitionFiles.length > 1),
			shadowedSameNameCallsIgnored: primary.shadowedSameNameCallsIgnored,
			unresolvedDynamicStringRefs: primary.unresolvedDynamicStringRefs,
			wildcardOrDynamicExports: primary.wildcardOrDynamicExports,
			warnings: dedupWarnings,
			analysisComplete:
				primary.analysisComplete &&
				dedupWarnings.length === 0 &&
				primary.unresolvedDynamicStringRefs === 0 &&
				primary.wildcardOrDynamicExports.length === 0,
			certaintyNote:
				"Static AST/import/graph analysis covers static bindings only and NEVER represents absolute runtime certainty (dynamic dispatch, eval, or reflection may escape static edges).",
		},
		provenance: {
			modeRequested: mode,
			enginesRun: enginesRun.length > 0 ? enginesRun : [primary.engine],
			primaryEngine: primary.engine,
			codegraphVersion: cgRes?.codegraphVersion ?? null,
			codegraphIndexPresent: cgRes?.codegraphIndexPresent ?? existsSync(join(resolve(request.workspacePath), ".codegraph", "codegraph.db")),
			codegraphIndexFresh: cgRes?.codegraphIndexFresh ?? null,
			typescriptVersion: astRes?.typescriptVersion ?? null,
			depth,
			analyzedFilesCount: digestInfo.filesCount,
			analyzedFilesDigestSha256: digestInfo.digestSha256,
			blockedOutOfBoundsPaths: scanMeta.blockedOutOfBoundsPaths,
		},
	};

	const brief = formatStructuralImpactBrief({
		...partial,
		costs: {
			indexingMs: cgRes?.indexingMs ?? 0,
			analysisMs,
			contextGeneratedChars: 0,
			estimatedContextTokensCharsDiv4: 0,
			llmTokensUsed: 0,
			additionalSpendUsd: 0,
		},
	});

	return {
		...partial,
		costs: {
			indexingMs: cgRes?.indexingMs ?? 0,
			analysisMs,
			contextGeneratedChars: brief.length,
			estimatedContextTokensCharsDiv4: Math.ceil(brief.length / 4),
			llmTokensUsed: 0,
			additionalSpendUsd: 0,
		},
		compactContextArtifact: brief,
	};
}

/**
 * Wraps `resolveStructuralImpact` into IDU-PI's existing `DirectResolverSpec` contract
 * so `idu_do` (`action: "resolve_direct"`) and `PodaController` invoke it uniformly under D0–D3 policy gates.
 */
export function createStructuralImpactDirectResolver(options: {
	workspacePath: string;
	mode?: StructuralResolutionMode;
	depth?: number;
	runCodeGraphCli?: (args: string[], cwd: string) => string;
}): DirectResolverSpec {
	return {
		id: "r0:structural-impact",
		description:
			"Deterministic structural symbol impact resolver using CodeGraph CLI JSON and/or TypeScript Compiler API AST (0 LLM tokens).",
		intent: "read",
		idempotent: true,
		endpointPolicy: {
			name: "r0:structural-impact",
			egress: "local_only",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			effectiveEndpoint: null,
		},
		matches: (query: string, args?: Record<string, unknown>) =>
			(typeof args?.targetSymbol === "string" && args.targetSymbol.trim().length > 0) ||
			/\b(callers|transitive|impact|dependencies|references|symbol)\b/i.test(query),
		execute: async (_query: string, args?: Record<string, unknown>) => {
			const symbolArg = typeof args?.targetSymbol === "string" && args.targetSymbol.trim()
				? args.targetSymbol.trim()
				: (() => {
						const m = /`([A-Za-z_$][A-Za-z0-9_$]*)`/.exec(_query);
						return m?.[1] ?? "";
					})();
			if (!symbolArg) {
				throw new Error("Structural impact resolver requires targetSymbol in arguments or backticked query.");
			}
			const fileHint = typeof args?.targetFileHint === "string" ? args.targetFileHint : null;
			return resolveStructuralImpact({
				workspacePath: options.workspacePath,
				targetSymbol: symbolArg,
				targetFileHint: fileHint,
				depth: options.depth,
				mode: options.mode,
				runCodeGraphCli: options.runCodeGraphCli,
			});
		},
	};
}
