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
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type * as tsNamespace from "typescript";
import type { DirectResolverSpec } from "../idu-do.js";

export const STRUCTURAL_RESOLVER_VERSION = "structural-resolver/v2";
export const STRUCTURAL_BRIEF_COMPRESSOR_VERSION = "impact-brief/v2";

export type StructuralEngineId = "codegraph_cli_json" | "typescript_ast_typechecker";
export type StructuralResolutionMode = "auto" | "codegraph_only" | "ast_only" | "dual_verify";

export type StructuralContextCategory =
	| "definitionFiles"
	| "intraFileCallers"
	| "directExternalCallerFiles"
	| "directReexporterFiles"
	| "transitiveCallerFiles"
	| "transitiveBarrelFiles"
	| "typeOnlyImportFiles"
	| "testFilesUsingSymbol"
	| "ambiguities";

export const ALL_STRUCTURAL_CONTEXT_CATEGORIES: readonly StructuralContextCategory[] = [
	"definitionFiles",
	"intraFileCallers",
	"directExternalCallerFiles",
	"directReexporterFiles",
	"transitiveCallerFiles",
	"transitiveBarrelFiles",
	"typeOnlyImportFiles",
	"testFilesUsingSymbol",
	"ambiguities",
];

export const DEFAULT_MISSION_STRUCTURAL_CATEGORIES: readonly StructuralContextCategory[] = [
	"definitionFiles",
	"directExternalCallerFiles",
	"directReexporterFiles",
	"transitiveCallerFiles",
	"transitiveBarrelFiles",
	"typeOnlyImportFiles",
	"ambiguities",
];

export type StructuralCategoryCoverageState =
	| "preserved_non_empty"
	| "verified_empty"
	| "omitted_during_compaction"
	| "unknown_or_uninspected";

export interface StructuralCategoryCoverageDetail {
	readonly category: StructuralContextCategory;
	readonly state: StructuralCategoryCoverageState;
	readonly requiredByMission: boolean;
	readonly resolverCount: number | null;
	readonly deliveredPresent: boolean;
	readonly detail: string;
}

export interface StructuralMissionContextRequirements {
	readonly requiredCategories?: readonly StructuralContextCategory[];
	readonly allowUnknownRequiredCategories?: boolean;
	readonly maxBriefChars?: number | null;
	readonly hardMaxDeliverableChars?: number | null;
}

export interface StructuralContextCoverageReport {
	readonly schemaVersion: 1;
	readonly resolverVersion: string;
	readonly compressorVersion: string;
	readonly deliveredArtifactKind: "compact_brief" | "authorized_full_artifact" | "abstained_none";
	readonly contextChars: number;
	readonly structuredJsonChars: number;
	readonly compactionRatio: number;
	readonly semanticCoverageRatio: number;
	readonly requiredCoverageRatio: number;
	readonly truncatedDuringCompaction: boolean;
	readonly sufficientForMission: boolean;
	readonly categories: readonly StructuralCategoryCoverageDetail[];
	readonly preservedNonEmptyCategories: readonly StructuralContextCategory[];
	readonly verifiedEmptyCategories: readonly StructuralContextCategory[];
	readonly omittedCategories: readonly StructuralContextCategory[];
	readonly unknownCategories: readonly StructuralContextCategory[];
	readonly missingRequiredCategories: readonly StructuralContextCategory[];
	readonly unknownRequiredCategories: readonly StructuralContextCategory[];
	readonly reductionReasons: readonly string[];
	readonly recommendedAction:
		| "deliver_compact_brief"
		| "expand_selectively"
		| "deliver_authorized_full_artifact"
		| "abstain_insufficient_context";
}

export interface StructuralImpactRequest {
	workspacePath: string;
	targetSymbol: string;
	targetFileHint?: string | null;
	depth?: number;
	mode?: StructuralResolutionMode;
	/** Optional mission context requirements checked against compacted brief. */
	missionRequirements?: StructuralMissionContextRequirements;
	/** Optional compact brief char ceiling / test omission simulation. */
	maxBriefChars?: number | null;
	omitCategoriesForCompaction?: readonly StructuralContextCategory[];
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
	truncatedByDepth?: boolean;
	dynamicDispatchRefs?: number;
	unresolvedImportsCount?: number;
	syntaxErrorsCount?: number;
	invariantViolations?: string[];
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
	requestedDepth?: number | null;
	maxHopReached?: number;
	analyzedFilesCount: number;
	analyzedFilesDigestSha256: string;
	/** Paths skipped/blocked because symlink, NTFS junction, or traversal escaped workspace realpath root. */
	blockedOutOfBoundsPaths: string[];
	selfVerificationRecommendedAction?: "accept_r0" | "selective_cross_verify" | "escalate_expose_or_specialize";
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
	/** Files importing only TypeScript types (`import type` / type-only specifiers) from definition files (`null`/omitted when engine did not inspect imports). */
	typeOnlyImportFiles?: string[] | null;
	testFilesUsingSymbol: string[];
	ambiguities: StructuralAmbiguityReport;
	provenance: StructuralProvenance;
	costs: StructuralResolutionCosts;
	compactContextArtifact: string;
	resolverVersion?: string;
	compressorVersion?: string;
	contextCoverage?: StructuralContextCoverageReport;
}

const CODE_EXTENSIONS = new Set([".mjs", ".js", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts"]);
const EXCLUDED_DIRS = new Set(["node_modules", ".git", ".codegraph", "dist", "build"]);

function isTestFileRelPath(relPath: string): boolean {
	const norm = relPath.replace(/\\/g, "/");
	return (
		/^(?:test|tests|__tests__)\//i.test(norm) ||
		/(?:^|\/)__tests__\//i.test(norm) ||
		/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(norm)
	);
}

function normRelPath(workspaceRoot: string, absPath: string): string {
	return relative(workspaceRoot, absPath).split(sep).join("/");
}

function isSubpath(parentAbs: string, candidateAbs: string): boolean {
	const rel = relative(parentAbs, candidateAbs);
	// A path on another drive comes back absolute from relative(). Resolving the relative path made every path look absolute
	// on POSIX, so nothing counted as inside the workspace there.
	return rel === "" || (!rel.startsWith("..") && !rel.includes(`..${sep}`) && !isAbsolute(rel));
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

/**
 * Whether a target reaches outside the workspace through a link. A target that does not exist yet is judged by its nearest
 * existing folder: `link/new.ts`, with `link` pointing outside, is outside too.
 */
function escapesThroughLinks(rootAbs: string, rootReal: string, targetAbs: string): boolean {
	if (!existsSync(rootAbs)) return false;
	// lstat, not exists: a dangling link is there even if what it points to is not, and its realpath then fails closed.
	// Only "no such entry" counts as absent; any other error (permissions) keeps the path, whose realpath then fails closed.
	const present = (path: string): boolean => {
		try {
			lstatSync(path);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			return code !== "ENOENT" && code !== "ENOTDIR";
		}
	};
	let probe = targetAbs;
	while (!present(probe)) {
		const up = dirname(probe);
		if (up === probe) return true;
		probe = up;
	}
	return !isWithinWorkspaceRealBoundary(rootReal, probe);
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
	typeOnlyImportFiles: string[] | null;
	testFilesUsingSymbol: string[];
	shadowedSameNameCallsIgnored: number;
	unresolvedDynamicStringRefs: number;
	dynamicDispatchRefs: number;
	unresolvedImportsCount: number;
	syntaxErrorsCount: number;
	truncatedByDepth: boolean;
	maxHopReached: number;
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

const ESM_TO_TS_EXT_MAP: Record<string, readonly string[]> = {
	".js": [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"],
	".jsx": [".tsx", ".ts", ".jsx", ".js"],
	".mjs": [".mts", ".mjs", ".ts", ".js"],
	".cjs": [".cts", ".cjs", ".ts", ".js"],
};
const ALL_CODE_EXT_ORDER = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".js", ".cjs", ".jsx"];

function resolveImportTargetAbs(
	fromAbs: string,
	specifier: string,
	absFileSet: Set<string>,
): { targetAbs: string | null; isRelative: boolean } {
	if (!specifier.startsWith(".")) return { targetAbs: null, isRelative: false };
	const direct = resolve(dirname(fromAbs), specifier);
	if (absFileSet.has(direct)) return { targetAbs: direct, isRelative: true };

	const ext = extname(direct).toLowerCase();
	const mapped = ESM_TO_TS_EXT_MAP[ext];
	if (mapped) {
		const stem = direct.slice(0, -ext.length);
		for (const mExt of mapped) {
			const cand = `${stem}${mExt}`;
			if (absFileSet.has(cand)) return { targetAbs: cand, isRelative: true };
		}
	}

	for (const candExt of ALL_CODE_EXT_ORDER) {
		const cand = `${direct}${candExt}`;
		if (absFileSet.has(cand)) return { targetAbs: cand, isRelative: true };
	}

	for (const candExt of ALL_CODE_EXT_ORDER) {
		const idxCand = join(direct, `index${candExt}`);
		if (absFileSet.has(idxCand)) return { targetAbs: idxCand, isRelative: true };
	}

	return { targetAbs: null, isRelative: true };
}

function resolveCanonicalSymbol(
	checker: tsNamespace.TypeChecker,
	ts: typeof tsNamespace,
	sym: tsNamespace.Symbol | undefined,
): tsNamespace.Symbol | undefined {
	let cur = sym;
	const seen = new Set<tsNamespace.Symbol>();
	while (cur && (cur.flags & ts.SymbolFlags.Alias) !== 0 && !seen.has(cur)) {
		seen.add(cur);
		try {
			const next = checker.getAliasedSymbol(cur);
			if (!next || next === cur) break;
			cur = next;
		} catch {
			break;
		}
	}
	return cur;
}

function runTypeScriptAstEngine(
	workspacePath: string,
	targetSymbol: string,
	targetFileHint: string | null,
	explicitDepth?: number,
): InternalEngineResult {
	const maxDepth =
		explicitDepth !== undefined && Number.isFinite(explicitDepth)
			? Math.max(0, Math.floor(explicitDepth))
			: Number.POSITIVE_INFINITY;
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
			typeOnlyImportFiles: null,
			testFilesUsingSymbol: [],
			shadowedSameNameCallsIgnored: 0,
			unresolvedDynamicStringRefs: 0,
			dynamicDispatchRefs: 0,
			unresolvedImportsCount: 0,
			syntaxErrorsCount: 0,
			truncatedByDepth: false,
			maxHopReached: 0,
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
	const definitionAbsSet = new Set<string>();
	const definitions: StructuralSymbolDefinition[] = [];
	const wildcardOrDynamicExports: string[] = [];
	const unresolvedImports: string[] = [];
	let syntaxErrorsCount = 0;
	const dynamicWarnings: string[] = [];
	const blockedNoteWarnings =
		blockedOutOfBoundsPaths.length > 0
			? [`Blocked ${blockedOutOfBoundsPaths.length} out-of-bounds/symlink/junction path(s).`]
			: [];

	const sfByAbs = new Map<string, tsNamespace.SourceFile>();
	const relByAbs = new Map<string, string>();
	for (const sf of program.getSourceFiles()) {
		const abs = resolve(sf.fileName);
		if (!absFileSet.has(abs)) continue;
		sfByAbs.set(abs, sf);
		relByAbs.set(abs, normRelPath(rootAbs, abs));
		const synDiags = program.getSyntacticDiagnostics(sf);
		syntaxErrorsCount += synDiags.length;
	}

	for (const [abs, sf] of sfByAbs.entries()) {
		const rel = relByAbs.get(abs)!;
		const modSym = checker.getSymbolAtLocation(sf);
		if (!modSym) continue;
		const exportsList = checker.getExportsOfModule(modSym);
		for (const exp of exportsList) {
			const resolvedSym = resolveCanonicalSymbol(checker, ts, exp);
			if (!resolvedSym || exp.getName() !== targetSymbol) continue;
			if (targetFileHint && rel !== targetFileHint) continue;
			for (const decl of resolvedSym.declarations ?? []) {
				const declFile = resolve(decl.getSourceFile().fileName);
				if (declFile === abs) {
					definitionSymbols.add(resolvedSym);
					definitionFiles.add(rel);
					definitionAbsSet.add(abs);
					const startLine = sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1;
					definitions.push({ file: rel, line: startLine, kind: "declaration" });
				}
			}
		}
	}

	interface CallableNode {
		id: string;
		abs: string;
		file: string;
		name: string;
		isModuleTopLevel: boolean;
		symbol: tsNamespace.Symbol | null;
	}

	const callableNodes = new Map<string, CallableNode>();
	const declToCallableId = new Map<tsNamespace.Node, string>();
	const symToCallableIds = new Map<tsNamespace.Symbol, Set<string>>();
	const aliasVarToSym = new Map<tsNamespace.Symbol, tsNamespace.Symbol>();

	const registerCallableSym = (sym: tsNamespace.Symbol | undefined, callableId: string) => {
		const canon = resolveCanonicalSymbol(checker, ts, sym);
		if (!canon) return;
		if (!symToCallableIds.has(canon)) symToCallableIds.set(canon, new Set());
		symToCallableIds.get(canon)!.add(callableId);
	};

	const isNamedOrBoundCallableDecl = (node: tsNamespace.Node): boolean => {
		if (
			ts.isFunctionDeclaration(node) ||
			ts.isMethodDeclaration(node) ||
			ts.isConstructorDeclaration(node) ||
			ts.isGetAccessorDeclaration(node) ||
			ts.isSetAccessorDeclaration(node)
		) {
			return true;
		}
		if (ts.isFunctionExpression(node) && node.name) return true;
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
			const p = node.parent;
			return Boolean(
				p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isExportAssignment(p)),
			);
		}
		return false;
	};

	const inferCallableName = (node: tsNamespace.Node): string => {
		if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
		if ((ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && ts.isIdentifier(node.name)) {
			return node.name.text;
		}
		if (ts.isConstructorDeclaration(node)) return "constructor";
		if (ts.isFunctionExpression(node) && node.name) return node.name.text;
		const p = node.parent;
		if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
		if (p && ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) return p.name.text;
		if (p && ts.isExportAssignment(p)) return "default";
		return "<anonymous>";
	};

	// Pass 1: collect all callable nodes & symbol-to-callable mappings
	for (const [abs, sf] of sfByAbs.entries()) {
		const rel = relByAbs.get(abs)!;
		const modId = `${abs}#mod`;
		callableNodes.set(modId, {
			id: modId,
			abs,
			file: rel,
			name: "<module>",
			isModuleTopLevel: true,
			symbol: checker.getSymbolAtLocation(sf) ?? null,
		});

		const collectCallables = (node: tsNamespace.Node) => {
			if (isNamedOrBoundCallableDecl(node)) {
				const cid = `${abs}#${node.pos}-${node.end}`;
				const cname = inferCallableName(node);
				let sym: tsNamespace.Symbol | undefined;
				if ("name" in node && node.name && ts.isIdentifier(node.name as tsNamespace.Node)) {
					sym = checker.getSymbolAtLocation(node.name as tsNamespace.Node);
				}
				if (!sym && node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
					sym = checker.getSymbolAtLocation(node.parent.name);
				}
				if (!sym && node.parent && ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) {
					sym = checker.getSymbolAtLocation(node.parent.name);
				}
				if (!sym) {
					sym = checker.getSymbolAtLocation(node);
				}
				const canon = resolveCanonicalSymbol(checker, ts, sym) ?? null;
				callableNodes.set(cid, {
					id: cid,
					abs,
					file: rel,
					name: cname,
					isModuleTopLevel: false,
					symbol: canon,
				});
				declToCallableId.set(node, cid);
				registerCallableSym(canon ?? undefined, cid);
				if (node.parent && ts.isExportAssignment(node.parent)) {
					registerCallableSym(checker.getSymbolAtLocation(node.parent), cid);
				}
			} else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
				if (!ts.isArrowFunction(node.initializer) && !ts.isFunctionExpression(node.initializer)) {
					const varSym = checker.getSymbolAtLocation(node.name);
					let initExpr: tsNamespace.Expression = node.initializer;
					let initSym = checker.getSymbolAtLocation(initExpr);
					if (!initSym && ts.isPropertyAccessExpression(initExpr)) {
						initSym = checker.getSymbolAtLocation(initExpr.name);
					}
					const canonVar = resolveCanonicalSymbol(checker, ts, varSym);
					const canonInit = resolveCanonicalSymbol(checker, ts, initSym);
					if (canonVar && canonInit && canonVar !== canonInit) {
						aliasVarToSym.set(canonVar, canonInit);
					}
				}
			}
			ts.forEachChild(node, collectCallables);
		};
		collectCallables(sf);
	}

	const unwrapSymbol = (sym: tsNamespace.Symbol | undefined): tsNamespace.Symbol | undefined => {
		let cur = resolveCanonicalSymbol(checker, ts, sym);
		const seen = new Set<tsNamespace.Symbol>();
		while (cur && aliasVarToSym.has(cur) && !seen.has(cur)) {
			seen.add(cur);
			cur = aliasVarToSym.get(cur);
		}
		return cur;
	};

	const isWorkspacePolymorphicOrCallbackSym = (sym: tsNamespace.Symbol | undefined): boolean => {
		if (!sym) return false;
		const decls = sym.declarations ?? [];
		for (const d of decls) {
			const declAbs = resolve(d.getSourceFile().fileName);
			if (!absFileSet.has(declAbs)) continue;
			if (
				ts.isMethodSignature(d) ||
				ts.isCallSignatureDeclaration(d) ||
				ts.isConstructSignatureDeclaration(d) ||
				ts.isPropertySignature(d) ||
				ts.isParameter(d) ||
				(ts.isMethodDeclaration(d) && !d.body)
			) {
				return true;
			}
		}
		return false;
	};

	interface ExportRefEdge {
		exporterAbs: string;
		sourceAbs: string | null;
		canonTargetSym: tsNamespace.Symbol | undefined;
	}

	const TARGET_NODE_ID = "__TARGET_SYMBOL__";
	const reverseCallEdges = new Map<string, Set<string>>();
	const addReverseEdge = (calleeId: string, callerId: string) => {
		if (!reverseCallEdges.has(calleeId)) reverseCallEdges.set(calleeId, new Set());
		reverseCallEdges.get(calleeId)!.add(callerId);
	};

	const barrelEdges: ExportRefEdge[] = [];
	const fileRecords = new Map<
		string,
		{
			abs: string;
			file: string;
			isDefinitionFile: boolean;
			isTestFile: boolean;
			importsTargetValue: boolean;
			importsTargetTypeOnly: boolean;
			callsTargetDirect: boolean;
			hasAnyExecutableUsageReachingGraph: boolean;
			intraFileCallers: Set<string>;
			shadowedSameNameRefs: number;
			unresolvedDynamicStringRefs: number;
			dynamicDispatchRefs: number;
		}
	>();

	// Pass 2: walk runtime calls, value/callback refs, value imports, and re-exports
	for (const [abs, sf] of sfByAbs.entries()) {
		const rel = relByAbs.get(abs)!;
		const rec = {
			abs,
			file: rel,
			isDefinitionFile: definitionAbsSet.has(abs),
			isTestFile: isTestFileRelPath(rel),
			importsTargetValue: false,
			importsTargetTypeOnly: false,
			callsTargetDirect: false,
			hasAnyExecutableUsageReachingGraph: false,
			intraFileCallers: new Set<string>(),
			shadowedSameNameRefs: 0,
			unresolvedDynamicStringRefs: 0,
			dynamicDispatchRefs: 0,
		};
		fileRecords.set(abs, rec);
		const modCallableId = `${abs}#mod`;

		const resolveCalleeExprSym = (expr: tsNamespace.Expression): tsNamespace.Symbol | undefined => {
			let s = checker.getSymbolAtLocation(expr);
			if (!s && ts.isPropertyAccessExpression(expr)) {
				s = checker.getSymbolAtLocation(expr.name);
			}
			return unwrapSymbol(s);
		};

		const visitRuntime = (node: tsNamespace.Node, currentCallableId: string, insideCallCallee: boolean) => {
			if (ts.isImportTypeNode(node)) {
				if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
					const impRes = resolveImportTargetAbs(abs, node.argument.literal.text, absFileSet);
					if (impRes.targetAbs && definitionAbsSet.has(impRes.targetAbs)) {
						rec.importsTargetTypeOnly = true;
					}
				}
				return;
			}
			if (
				ts.isTypeNode(node) ||
				ts.isInterfaceDeclaration(node) ||
				ts.isTypeAliasDeclaration(node)
			) {
				return;
			}

			if (ts.isImportDeclaration(node)) {
				if (ts.isStringLiteral(node.moduleSpecifier)) {
					const impRes = resolveImportTargetAbs(abs, node.moduleSpecifier.text, absFileSet);
					if (impRes.isRelative && !impRes.targetAbs) {
						unresolvedImports.push(`${rel}: cannot resolve relative import "${node.moduleSpecifier.text}"`);
					}
					const pointsToDef = Boolean(impRes.targetAbs && definitionAbsSet.has(impRes.targetAbs));
					if (node.importClause?.isTypeOnly) {
						if (pointsToDef) rec.importsTargetTypeOnly = true;
					} else if (node.importClause) {
						const clause = node.importClause;
						if (clause.name) {
							const sym = unwrapSymbol(checker.getSymbolAtLocation(clause.name));
							if (sym && definitionSymbols.has(sym)) rec.importsTargetValue = true;
						}
						if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
							for (const spec of clause.namedBindings.elements) {
								if (spec.isTypeOnly) {
									if (pointsToDef) rec.importsTargetTypeOnly = true;
									continue;
								}
								const sym = unwrapSymbol(checker.getSymbolAtLocation(spec.name));
								if (sym && definitionSymbols.has(sym)) rec.importsTargetValue = true;
							}
						}
						if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
							if (pointsToDef) {
								rec.importsTargetValue = true;
							}
						}
					}
				}
				return;
			}

			if (ts.isExportDeclaration(node)) {
				let sourceAbs: string | null = null;
				if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
					const expRes = resolveImportTargetAbs(abs, node.moduleSpecifier.text, absFileSet);
					if (expRes.isRelative && !expRes.targetAbs) {
						unresolvedImports.push(`${rel}: cannot resolve relative export "${node.moduleSpecifier.text}"`);
					}
					sourceAbs = expRes.targetAbs;
				}
				if (node.isTypeOnly) return;
				if (!node.exportClause) {
					wildcardOrDynamicExports.push(rel);
					return;
				}
				if (ts.isNamedExports(node.exportClause)) {
					for (const spec of node.exportClause.elements) {
						if (spec.isTypeOnly) continue;
						const sym = checker.getSymbolAtLocation(spec.propertyName ?? spec.name);
						const canon = unwrapSymbol(sym);
						barrelEdges.push({ exporterAbs: abs, sourceAbs, canonTargetSym: canon });
					}
				}
				return;
			}

			if (ts.isExportAssignment(node) && !node.isExportEquals) {
				const exprSym = unwrapSymbol(
					ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)
						? resolveCalleeExprSym(node.expression)
						: checker.getSymbolAtLocation(node.expression),
				);
				if (exprSym) {
					barrelEdges.push({ exporterAbs: abs, sourceAbs: null, canonTargetSym: exprSym });
				}
			}

			let nextCallableId = currentCallableId;
			const declCid = declToCallableId.get(node);
			if (declCid) nextCallableId = declCid;

			if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
				const expr = node.expression;
				if (ts.isCallExpression(node) && expr.kind === ts.SyntaxKind.ImportKeyword) {
					const firstArg = node.arguments[0];
					if (!firstArg || !ts.isStringLiteral(firstArg)) {
						rec.dynamicDispatchRefs += 1;
						dynamicWarnings.push(`Dynamic import() expression in ${rel}.`);
					} else {
						const dynImp = resolveImportTargetAbs(abs, firstArg.text, absFileSet);
						if (dynImp.isRelative && !dynImp.targetAbs) {
							unresolvedImports.push(`${rel}: cannot resolve dynamic import "${firstArg.text}"`);
						}
					}
				} else if (ts.isIdentifier(expr) && (expr.text === "eval" || expr.text === "Function")) {
					rec.dynamicDispatchRefs += 1;
					dynamicWarnings.push(`Dynamic ${expr.text}() invocation in ${rel}.`);
				} else if (
					ts.isPropertyAccessExpression(expr) &&
					ts.isIdentifier(expr.expression) &&
					expr.expression.text === "Reflect" &&
					(expr.name.text === "apply" || expr.name.text === "construct")
				) {
					rec.dynamicDispatchRefs += 1;
					dynamicWarnings.push(`Dynamic Reflect.${expr.name.text}() invocation in ${rel}.`);
				} else if (ts.isElementAccessExpression(expr)) {
					const arg = expr.argumentExpression;
					if (ts.isStringLiteral(arg) && arg.text === targetSymbol) {
						rec.unresolvedDynamicStringRefs += 1;
					} else {
						rec.dynamicDispatchRefs += 1;
						dynamicWarnings.push(`Computed element bracket invocation in ${rel}.`);
					}
				} else {
					const resolved = resolveCalleeExprSym(expr);
					if (resolved && definitionSymbols.has(resolved)) {
						if (rec.isDefinitionFile) {
							const fnInfo = callableNodes.get(nextCallableId);
							if (fnInfo && !fnInfo.isModuleTopLevel && fnInfo.name !== targetSymbol) {
								rec.intraFileCallers.add(fnInfo.name);
							}
						} else {
							rec.callsTargetDirect = true;
							rec.hasAnyExecutableUsageReachingGraph = true;
						}
						addReverseEdge(TARGET_NODE_ID, nextCallableId);
					} else {
						if (
							(ts.isIdentifier(expr) && expr.text === targetSymbol) ||
							(ts.isPropertyAccessExpression(expr) && expr.name.text === targetSymbol)
						) {
							rec.shadowedSameNameRefs += 1;
						}
						if (resolved && symToCallableIds.has(resolved)) {
							for (const targetCid of symToCallableIds.get(resolved)!) {
								if (targetCid !== nextCallableId) {
									addReverseEdge(targetCid, nextCallableId);
								}
							}
						} else if (isWorkspacePolymorphicOrCallbackSym(resolved)) {
							rec.dynamicDispatchRefs += 1;
							dynamicWarnings.push(`Polymorphic/callback dispatch via "${resolved?.getName() ?? "unknown"}" in ${rel}.`);
						}
					}
				}

				if (ts.isCallExpression(node)) {
					visitRuntime(node.expression, nextCallableId, true);
					for (const arg of node.arguments) visitRuntime(arg, nextCallableId, false);
				} else {
					visitRuntime(node.expression, nextCallableId, true);
					for (const arg of node.arguments ?? []) visitRuntime(arg, nextCallableId, false);
				}
				return;
			}

			// First-class executable references (callbacks passed like `items.map(priceWithTax)`, return/assignment values)
			if (!insideCallCallee && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))) {
				const isDeclName =
					(node.parent && "name" in node.parent && (node.parent as { name?: unknown }).name === node) ||
					(node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node);
				if (!isDeclName) {
					const refSym = resolveCalleeExprSym(node);
					if (refSym && definitionSymbols.has(refSym)) {
						if (rec.isDefinitionFile) {
							const fnInfo = callableNodes.get(nextCallableId);
							if (fnInfo && !fnInfo.isModuleTopLevel && fnInfo.name !== targetSymbol) {
								rec.intraFileCallers.add(fnInfo.name);
							}
						} else {
							rec.callsTargetDirect = true;
							rec.hasAnyExecutableUsageReachingGraph = true;
						}
						addReverseEdge(TARGET_NODE_ID, nextCallableId);
					} else if (refSym && symToCallableIds.has(refSym)) {
						for (const targetCid of symToCallableIds.get(refSym)!) {
							if (targetCid !== nextCallableId) {
								addReverseEdge(targetCid, nextCallableId);
							}
						}
					}
				}
			}

			ts.forEachChild(node, (child) => visitRuntime(child, nextCallableId, false));
		};

		visitRuntime(sf, modCallableId, false);
	}

	// Pass 3: reverse BFS across callable call-graph with explicit depth bounds & cycle handling
	const directExternalCallerAbs = new Set<string>();
	const directReexporterAbs = new Set<string>();
	const transitiveCallerAbs = new Set<string>();
	const transitiveBarrelAbs = new Set<string>();
	const testFilesUsingSymbol = new Set<string>();

	for (const rec of fileRecords.values()) {
		if (rec.isTestFile) {
			if (rec.importsTargetValue || rec.callsTargetDirect) {
				testFilesUsingSymbol.add(rec.file);
			}
		} else if (!rec.isDefinitionFile && rec.callsTargetDirect) {
			directExternalCallerAbs.add(rec.abs);
		}
	}

	const visitedCallables = new Set<string>();
	const bfsQueue: Array<{ callableId: string; hop: number }> = [];
	let truncatedByDepth = false;
	let maxHopReached = 0;

	const hop1Callers = reverseCallEdges.get(TARGET_NODE_ID);
	if (hop1Callers && hop1Callers.size > 0) {
		if (maxDepth < 1) {
			truncatedByDepth = true;
		} else {
			for (const cid of hop1Callers) {
				const cNode = callableNodes.get(cid);
				if (!cNode) continue;
				const rec = fileRecords.get(cNode.abs);
				if (!rec || rec.isTestFile) continue;
				if (!visitedCallables.has(cid)) {
					visitedCallables.add(cid);
					maxHopReached = Math.max(maxHopReached, 1);
					bfsQueue.push({ callableId: cid, hop: 1 });
					if (!rec.isDefinitionFile) {
						directExternalCallerAbs.add(rec.abs);
					}
				}
			}
		}
	}

	// Index pure barrel re-exports by canonical target symbol (callable or definition target)
	const barrelsByCallableId = new Map<string, Set<string>>();
	const barrelsDirectTarget: Array<{ exporterAbs: string; sourceAbs: string | null }> = [];
	for (const edge of barrelEdges) {
		if (!edge.canonTargetSym) continue;
		const expRec = fileRecords.get(edge.exporterAbs);
		if (!expRec || expRec.isTestFile || expRec.isDefinitionFile) continue;
		if (definitionSymbols.has(edge.canonTargetSym)) {
			barrelsDirectTarget.push({ exporterAbs: edge.exporterAbs, sourceAbs: edge.sourceAbs });
		} else if (symToCallableIds.has(edge.canonTargetSym)) {
			for (const cid of symToCallableIds.get(edge.canonTargetSym)!) {
				if (!barrelsByCallableId.has(cid)) barrelsByCallableId.set(cid, new Set());
				barrelsByCallableId.get(cid)!.add(edge.exporterAbs);
			}
		}
	}

	while (bfsQueue.length > 0) {
		const { callableId, hop } = bfsQueue.shift()!;

		// Check pure barrel facades re-exporting an affected callable at hop -> hop+1
		const barrelSet = barrelsByCallableId.get(callableId);
		if (barrelSet && barrelSet.size > 0) {
			if (hop + 1 > maxDepth) {
				truncatedByDepth = true;
			} else {
				for (const bAbs of barrelSet) {
					const bRec = fileRecords.get(bAbs);
					if (!bRec || bRec.isDefinitionFile || bRec.isTestFile || bRec.callsTargetDirect) continue;
					if (!directExternalCallerAbs.has(bAbs) && !transitiveCallerAbs.has(bAbs)) {
						transitiveBarrelAbs.add(bAbs);
						maxHopReached = Math.max(maxHopReached, hop + 1);
					}
				}
			}
		}

		// Expand callers invoking this callable
		const incomingCallers = reverseCallEdges.get(callableId);
		if (!incomingCallers) continue;
		for (const callerCid of incomingCallers) {
			const callerNode = callableNodes.get(callerCid);
			if (!callerNode) continue;
			const callerRec = fileRecords.get(callerNode.abs);
			if (!callerRec || callerRec.isTestFile) continue;
			if (callerCid === TARGET_NODE_ID) continue;
			if (visitedCallables.has(callerCid)) continue;
			if (hop + 1 > maxDepth) {
				truncatedByDepth = true;
				continue;
			}
			visitedCallables.add(callerCid);
			maxHopReached = Math.max(maxHopReached, hop + 1);
			bfsQueue.push({ callableId: callerCid, hop: hop + 1 });
			if (!callerRec.isDefinitionFile && !directExternalCallerAbs.has(callerRec.abs)) {
				transitiveCallerAbs.add(callerRec.abs);
				callerRec.hasAnyExecutableUsageReachingGraph = true;
			}
		}
	}

	// Direct vs chained barrels re-exporting targetSymbol without calling anything reaching target
	const barrelHopQueue: Array<{ abs: string; hop: number }> = [];
	const seenDirectTargetBarrels = new Set<string>();
	for (const edge of barrelsDirectTarget) {
		const expRec = fileRecords.get(edge.exporterAbs);
		if (!expRec || directExternalCallerAbs.has(edge.exporterAbs) || transitiveCallerAbs.has(edge.exporterAbs)) {
			continue;
		}
		const fromDefDirectly = edge.sourceAbs === null || definitionAbsSet.has(edge.sourceAbs);
		if (fromDefDirectly) {
			if (maxDepth < 1) {
				truncatedByDepth = true;
			} else {
				directReexporterAbs.add(edge.exporterAbs);
				maxHopReached = Math.max(maxHopReached, 1);
				if (!seenDirectTargetBarrels.has(edge.exporterAbs)) {
					seenDirectTargetBarrels.add(edge.exporterAbs);
					barrelHopQueue.push({ abs: edge.exporterAbs, hop: 1 });
				}
			}
		}
	}
	while (barrelHopQueue.length > 0) {
		const cur = barrelHopQueue.shift()!;
		for (const edge of barrelsDirectTarget) {
			if (edge.sourceAbs !== cur.abs) continue;
			const expRec = fileRecords.get(edge.exporterAbs);
			if (!expRec || directExternalCallerAbs.has(edge.exporterAbs) || transitiveCallerAbs.has(edge.exporterAbs) || directReexporterAbs.has(edge.exporterAbs)) {
				continue;
			}
			if (cur.hop + 1 > maxDepth) {
				truncatedByDepth = true;
				continue;
			}
			if (!seenDirectTargetBarrels.has(edge.exporterAbs)) {
				seenDirectTargetBarrels.add(edge.exporterAbs);
				transitiveBarrelAbs.add(edge.exporterAbs);
				maxHopReached = Math.max(maxHopReached, cur.hop + 1);
				barrelHopQueue.push({ abs: edge.exporterAbs, hop: cur.hop + 1 });
			}
		}
	}

	// Strict precedence reconciliation so sets remain mutually disjoint
	for (const tAbs of [...transitiveBarrelAbs]) {
		if (definitionAbsSet.has(tAbs) || directExternalCallerAbs.has(tAbs) || directReexporterAbs.has(tAbs) || transitiveCallerAbs.has(tAbs)) {
			transitiveBarrelAbs.delete(tAbs);
		}
	}
	for (const tcAbs of [...transitiveCallerAbs]) {
		if (definitionAbsSet.has(tcAbs) || directExternalCallerAbs.has(tcAbs)) {
			transitiveCallerAbs.delete(tcAbs);
		}
	}
	for (const drAbs of [...directReexporterAbs]) {
		if (definitionAbsSet.has(drAbs) || directExternalCallerAbs.has(drAbs)) {
			directReexporterAbs.delete(drAbs);
		}
	}

	const typeOnlyImportFiles = [...fileRecords.entries()]
		.filter(
			([abs, r]) =>
				!r.isDefinitionFile &&
				!r.isTestFile &&
				r.importsTargetTypeOnly &&
				!r.importsTargetValue &&
				!r.callsTargetDirect &&
				!r.hasAnyExecutableUsageReachingGraph &&
				!directExternalCallerAbs.has(abs) &&
				!directReexporterAbs.has(abs) &&
				!transitiveCallerAbs.has(abs) &&
				!transitiveBarrelAbs.has(abs),
		)
		.map(([, r]) => r.file)
		.sort();

	const shadowedCount = [...fileRecords.values()].reduce((s, r) => s + r.shadowedSameNameRefs, 0);
	const dynCount = [...fileRecords.values()].reduce((s, r) => s + r.unresolvedDynamicStringRefs, 0);
	const dynDispatchCount = [...fileRecords.values()].reduce((s, r) => s + r.dynamicDispatchRefs, 0);
	const warnings: string[] = [];
	if (definitionFiles.size > 1) {
		warnings.push(`Multiple definitions found for "${targetSymbol}": ${[...definitionFiles].join(", ")}.`);
	}
	if (truncatedByDepth) {
		warnings.push(`Call-graph traversal truncated at explicit depth=${explicitDepth}; deeper caller(s) exist.`);
	}
	if (dynCount > 0) {
		warnings.push(`${dynCount} unresolved dynamic bracket invocation(s) referencing "${targetSymbol}".`);
	}
	warnings.push(...dynamicWarnings);
	if (wildcardOrDynamicExports.length > 0) {
		warnings.push(`Wildcard export(s) (` + "`export *`" + `) present in: ${wildcardOrDynamicExports.join(", ")}.`);
	}
	warnings.push(...unresolvedImports);
	if (syntaxErrorsCount > 0) {
		warnings.push(`${syntaxErrorsCount} syntactic parse error(s) present in workspace source file(s).`);
	}
	warnings.push(...blockedNoteWarnings);

	const dedupWarnings = [...new Set(warnings)];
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
		transitiveCallerFiles: [...transitiveCallerAbs].map((a) => fileRecords.get(a)!.file).sort(),
		transitiveBarrelFiles: [...transitiveBarrelAbs].map((a) => fileRecords.get(a)!.file).sort(),
		typeOnlyImportFiles,
		testFilesUsingSymbol: [...testFilesUsingSymbol].sort(),
		shadowedSameNameCallsIgnored: shadowedCount,
		unresolvedDynamicStringRefs: dynCount,
		dynamicDispatchRefs: dynDispatchCount,
		unresolvedImportsCount: unresolvedImports.length,
		syntaxErrorsCount,
		truncatedByDepth,
		maxHopReached,
		wildcardOrDynamicExports: [...new Set(wildcardOrDynamicExports)].sort(),
		warnings: dedupWarnings,
		analysisComplete:
			definitionFiles.size > 0 &&
			!truncatedByDepth &&
			dynCount === 0 &&
			dynDispatchCount === 0 &&
			wildcardOrDynamicExports.length === 0 &&
			unresolvedImports.length === 0 &&
			syntaxErrorsCount === 0 &&
			dedupWarnings.length === 0,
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
		typeOnlyImportFiles: null,
		testFilesUsingSymbol: [],
		shadowedSameNameCallsIgnored: 0,
		unresolvedDynamicStringRefs: 0,
		dynamicDispatchRefs: 0,
		unresolvedImportsCount: 0,
		syntaxErrorsCount: 0,
		truncatedByDepth: false,
		maxHopReached: 0,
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
		if (!isSubpath(rootAbs, hintAbs) || escapesThroughLinks(rootAbs, rootReal, hintAbs)) {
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
		/** CodeGraph CLI callers/impact does not inspect TS import-type bindings; keep explicitly null (`unknown`), NEVER `[]`. */
		typeOnlyImportFiles: null,
		testFilesUsingSymbol: [...testSet].sort(),
		shadowedSameNameCallsIgnored: Math.max(0, (callersJson.targets?.length ?? 1) - 1),
		unresolvedDynamicStringRefs: 0,
		dynamicDispatchRefs: 0,
		unresolvedImportsCount: 0,
		syntaxErrorsCount: 0,
		truncatedByDepth: false,
		maxHopReached: Math.max(transitiveCallers.length > 0 || filteredBarrels.length > 0 ? 2 : directExternalSet.size > 0 || directReexporterFiles.length > 0 ? 1 : 0),
		wildcardOrDynamicExports: [],
		warnings,
		analysisComplete: defFilesSet.size > 0 && indexFresh !== false && !callersJson.ambiguous,
		indexingMs: 0,
	};
}

export interface StructuralInvariantCheckResult {
	readonly valid: boolean;
	readonly violations: readonly string[];
	readonly uncertaintyReasons: readonly string[];
	readonly recommendedAction: "accept_r0" | "selective_cross_verify" | "escalate_expose_or_specialize";
}

function isSortedUnique(arr: readonly string[]): boolean {
	for (let i = 1; i < arr.length; i++) {
		if (arr[i].localeCompare(arr[i - 1]) <= 0) return false;
	}
	return true;
}

/**
 * Cheap deterministic verifier of PODA's structural output (0 LLM tokens, ~0 ms).
 * Checks set disjointness, sorted uniqueness, transitive union integrity, and
 * epistemic honesty (truncated / dynamic / stale / warning cases NEVER claim analysisComplete=true).
 */
export function verifyStructuralImpactInvariants(
	res: Omit<StructuralImpactResult, "compactContextArtifact" | "costs">,
): StructuralInvariantCheckResult {
	const violations: string[] = [];
	const defSet = new Set(res.definitionFiles);
	const directSet = new Set(res.directExternalCallerFiles);
	const reexpSet = new Set(res.directReexporterFiles);
	const transSet = new Set(res.transitiveCallerFiles);
	const barrelSet = new Set(res.transitiveBarrelFiles);
	const typeOnlySet = new Set(res.typeOnlyImportFiles ?? []);

	for (const f of defSet) {
		if (directSet.has(f) || reexpSet.has(f) || transSet.has(f) || barrelSet.has(f) || typeOnlySet.has(f)) {
			violations.push(`Disjointness violation: definition file "${f}" also classified as caller, barrel, or type-only import.`);
		}
	}
	for (const f of directSet) {
		if (transSet.has(f)) violations.push(`Disjointness violation: direct caller "${f}" duplicated in transitiveCallerFiles.`);
		if (reexpSet.has(f)) violations.push(`Disjointness violation: direct caller "${f}" duplicated in directReexporterFiles.`);
		if (barrelSet.has(f)) violations.push(`Disjointness violation: direct caller "${f}" duplicated in transitiveBarrelFiles.`);
		if (typeOnlySet.has(f)) violations.push(`Disjointness violation: direct caller "${f}" duplicated in typeOnlyImportFiles.`);
	}
	for (const f of transSet) {
		if (barrelSet.has(f)) violations.push(`Disjointness violation: transitive caller "${f}" duplicated in transitiveBarrelFiles.`);
		if (typeOnlySet.has(f)) violations.push(`Disjointness violation: transitive caller "${f}" duplicated in typeOnlyImportFiles.`);
	}
	for (const f of reexpSet) {
		if (barrelSet.has(f)) violations.push(`Disjointness violation: direct re-exporter "${f}" duplicated in transitiveBarrelFiles.`);
		if (typeOnlySet.has(f)) violations.push(`Disjointness violation: direct re-exporter "${f}" duplicated in typeOnlyImportFiles.`);
	}
	for (const f of barrelSet) {
		if (typeOnlySet.has(f)) violations.push(`Disjointness violation: transitive barrel "${f}" duplicated in typeOnlyImportFiles.`);
	}

	if (
		!isSortedUnique(res.definitionFiles) ||
		!isSortedUnique(res.directExternalCallerFiles) ||
		!isSortedUnique(res.directReexporterFiles) ||
		!isSortedUnique(res.transitiveCallerFiles) ||
		!isSortedUnique(res.transitiveBarrelFiles) ||
		(res.typeOnlyImportFiles != null && !isSortedUnique(res.typeOnlyImportFiles))
	) {
		violations.push("Ordering/uniqueness invariant failed on one or more file arrays.");
	}

	const expectedAffected = [...new Set([...res.transitiveCallerFiles, ...res.transitiveBarrelFiles])].sort();
	if (JSON.stringify(expectedAffected) !== JSON.stringify(res.transitiveAffectedFiles)) {
		violations.push("transitiveAffectedFiles does not equal sorted union of transitiveCallerFiles and transitiveBarrelFiles.");
	}

	const uncertaintyReasons: string[] = [];
	if (!res.ok || res.definitionFiles.length === 0) uncertaintyReasons.push("no_definition_found");
	if (res.ambiguities.truncatedByDepth) uncertaintyReasons.push("truncated_by_depth");
	if ((res.ambiguities.dynamicDispatchRefs ?? 0) > 0) uncertaintyReasons.push("dynamic_dispatch_refs");
	if (res.ambiguities.unresolvedDynamicStringRefs > 0) uncertaintyReasons.push("unresolved_dynamic_string_refs");
	if (res.ambiguities.wildcardOrDynamicExports.length > 0) uncertaintyReasons.push("wildcard_exports");
	if ((res.ambiguities.unresolvedImportsCount ?? 0) > 0) uncertaintyReasons.push("unresolved_relative_imports");
	if ((res.ambiguities.syntaxErrorsCount ?? 0) > 0) uncertaintyReasons.push("syntax_errors");
	if (res.provenance.codegraphIndexFresh === false) uncertaintyReasons.push("stale_codegraph_index");
	if (res.provenance.blockedOutOfBoundsPaths.length > 0) uncertaintyReasons.push("blocked_out_of_bounds_paths");
	if (res.ambiguities.warnings.length > 0) uncertaintyReasons.push("resolver_warnings_present");

	if (res.ambiguities.analysisComplete && uncertaintyReasons.length > 0) {
		violations.push(
			`Completeness violation: analysisComplete=true despite uncertainty (${uncertaintyReasons.join(", ")}).`,
		);
	}

	let recommendedAction: StructuralInvariantCheckResult["recommendedAction"] = "accept_r0";
	if (violations.length > 0 || !res.ok || res.definitionFiles.length === 0) {
		recommendedAction = "escalate_expose_or_specialize";
	} else if (!res.ambiguities.analysisComplete || uncertaintyReasons.length > 0) {
		const ranBoth = res.provenance.enginesRun.includes("codegraph_cli_json") && res.provenance.enginesRun.includes("typescript_ast_typechecker");
		const canTryPeer =
			!ranBoth &&
			res.provenance.modeRequested === "auto" &&
			res.provenance.codegraphIndexPresent &&
			res.provenance.codegraphIndexFresh !== false;
		recommendedAction = canTryPeer ? "selective_cross_verify" : "escalate_expose_or_specialize";
	}

	return {
		valid: violations.length === 0,
		violations,
		uncertaintyReasons: [...new Set(uncertaintyReasons)],
		recommendedAction,
	};
}

export interface StructuralBriefFormatOptions {
	readonly omitCategories?: readonly StructuralContextCategory[];
	readonly maxBriefChars?: number | null;
}

export function formatStructuralImpactBrief(
	res: Omit<StructuralImpactResult, "compactContextArtifact">,
	options?: StructuralBriefFormatOptions,
): string {
	const omitted = new Set(options?.omitCategories ?? []);
	const typeOnlyVal = res.typeOnlyImportFiles ?? null;
	const typeOnlyDisplay =
		typeOnlyVal === null
			? '"unknown (uninspected by engine)"'
			: JSON.stringify(typeOnlyVal);

	const header = `[PODA R0 STRUCTURAL_IMPACT symbol=${res.targetSymbol} engine=${res.provenance.primaryEngine} digest=${res.provenance.analyzedFilesDigestSha256.slice(0, 12)} resolver=${STRUCTURAL_RESOLVER_VERSION} compressor=${STRUCTURAL_BRIEF_COMPRESSOR_VERSION}]`;
	const categoryLines: Array<{ cat: StructuralContextCategory; line: string }> = [
		{
			cat: "definitionFiles",
			line: `definitionFiles (do NOT treat as external direct callers): ${JSON.stringify(res.definitionFiles)}`,
		},
		{
			cat: "intraFileCallers",
			line: `intraFileCallers: ${JSON.stringify(res.intraFileCallers)}`,
		},
		{
			cat: "directExternalCallerFiles",
			line: `directExternalCallerFiles: ${JSON.stringify(res.directExternalCallerFiles)}`,
		},
		{
			cat: "directReexporterFiles",
			line: `directReexporterFiles: ${JSON.stringify(res.directReexporterFiles)}`,
		},
		{
			cat: "transitiveCallerFiles",
			line: `transitiveCallerFiles: ${JSON.stringify(res.transitiveCallerFiles)}`,
		},
		{
			cat: "transitiveBarrelFiles",
			line: `transitiveBarrelFiles: ${JSON.stringify(res.transitiveBarrelFiles)}`,
		},
		{
			cat: "typeOnlyImportFiles",
			line: `typeOnlyImports: ${typeOnlyDisplay}`,
		},
		{
			cat: "testFilesUsingSymbol",
			line: `testFilesUsingSymbol: ${JSON.stringify(res.testFilesUsingSymbol)}`,
		},
		{
			cat: "ambiguities",
			line: `analysisComplete=${res.ambiguities.analysisComplete} | shadowedIgnored=${res.ambiguities.shadowedSameNameCallsIgnored} | dynamicRefs=${res.ambiguities.unresolvedDynamicStringRefs} | unresolvedImports=${res.ambiguities.unresolvedImportsCount ?? 0} | syntaxErrors=${res.ambiguities.syntaxErrorsCount ?? 0} | truncatedByDepth=${Boolean(res.ambiguities.truncatedByDepth)}`,
		},
	];

	const kept = categoryLines.filter((c) => !omitted.has(c.cat)).map((c) => c.line);
	if (res.ambiguities.warnings.length > 0 && !omitted.has("ambiguities")) {
		kept.push(`warnings: ${res.ambiguities.warnings.join(" ; ")}`);
	}
	let rendered = [header, ...kept].join("\n");
	if (typeof options?.maxBriefChars === "number" && Number.isFinite(options.maxBriefChars) && options.maxBriefChars >= 0 && rendered.length > options.maxBriefChars) {
		const marker = "\n[TRUNCATED_DURING_COMPACTION]";
		const cap = Math.max(0, options.maxBriefChars - marker.length);
		rendered = `${rendered.slice(0, cap)}${marker}`.slice(0, options.maxBriefChars);
	}
	return rendered;
}

export function formatAuthorizedFullStructuralArtifact(
	res: Omit<StructuralImpactResult, "compactContextArtifact" | "costs" | "contextCoverage">,
): string {
	return JSON.stringify(
		{
			artifactKind: "authorized_full_structural_impact",
			resolverVersion: STRUCTURAL_RESOLVER_VERSION,
			compressorVersion: STRUCTURAL_BRIEF_COMPRESSOR_VERSION,
			targetSymbol: res.targetSymbol,
			definitionFiles: res.definitionFiles,
			intraFileCallers: res.intraFileCallers,
			directExternalCallerFiles: res.directExternalCallerFiles,
			directReexporterFiles: res.directReexporterFiles,
			transitiveCallerFiles: res.transitiveCallerFiles,
			transitiveBarrelFiles: res.transitiveBarrelFiles,
			typeOnlyImports: res.typeOnlyImportFiles,
			testFilesUsingSymbol: res.testFilesUsingSymbol,
			ambiguities: {
				analysisComplete: res.ambiguities.analysisComplete,
				shadowedSameNameCallsIgnored: res.ambiguities.shadowedSameNameCallsIgnored,
				unresolvedDynamicStringRefs: res.ambiguities.unresolvedDynamicStringRefs,
				unresolvedImportsCount: res.ambiguities.unresolvedImportsCount ?? 0,
				syntaxErrorsCount: res.ambiguities.syntaxErrorsCount ?? 0,
				truncatedByDepth: Boolean(res.ambiguities.truncatedByDepth),
				warnings: res.ambiguities.warnings,
			},
			provenance: {
				primaryEngine: res.provenance.primaryEngine,
				analyzedFilesDigestSha256: res.provenance.analyzedFilesDigestSha256,
			},
		},
		null,
		2,
	);
}

function getResolverCategoryValue(
	res: Omit<StructuralImpactResult, "compactContextArtifact" | "costs" | "contextCoverage">,
	cat: StructuralContextCategory,
): unknown {
	switch (cat) {
		case "definitionFiles":
			return res.definitionFiles;
		case "intraFileCallers":
			return res.intraFileCallers;
		case "directExternalCallerFiles":
			return res.directExternalCallerFiles;
		case "directReexporterFiles":
			return res.directReexporterFiles;
		case "transitiveCallerFiles":
			return res.transitiveCallerFiles;
		case "transitiveBarrelFiles":
			return res.transitiveBarrelFiles;
		case "typeOnlyImportFiles":
			return res.typeOnlyImportFiles ?? null;
		case "testFilesUsingSymbol":
			return res.testFilesUsingSymbol;
		case "ambiguities":
			return res.ambiguities.analysisComplete;
	}
}

function extractLineJsonValue(deliveredArtifact: string, prefixPattern: RegExp): { found: boolean; raw: string } {
	for (const line of deliveredArtifact.split(/\r?\n/)) {
		const trimmed = line.trim();
		const m = prefixPattern.exec(trimmed);
		if (m) {
			return { found: true, raw: m[1].trim() };
		}
	}
	return { found: false, raw: "" };
}

/**
 * Audits semantic preservation across:
 *   1. Structured resolver output (`res`)
 *   2. Mission-specific context requirements (`requirements`)
 *   3. Compact (or authorized full) context string actually delivered to the executor
 * Strictly distinguishes `omitted_during_compaction`, `unknown_or_uninspected`, and `verified_empty` (`[]`).
 */
export function evaluateStructuralContextCoverage(
	res: Omit<StructuralImpactResult, "compactContextArtifact" | "costs" | "contextCoverage">,
	deliveredArtifact: string | null,
	requirements?: StructuralMissionContextRequirements,
): StructuralContextCoverageReport {
	const requiredSet = new Set<StructuralContextCategory>(
		requirements?.requiredCategories ?? DEFAULT_MISSION_STRUCTURAL_CATEGORIES,
	);
	const structuredPayload = JSON.stringify({
		definitionFiles: res.definitionFiles,
		intraFileCallers: res.intraFileCallers,
		directExternalCallerFiles: res.directExternalCallerFiles,
		directReexporterFiles: res.directReexporterFiles,
		transitiveCallerFiles: res.transitiveCallerFiles,
		transitiveBarrelFiles: res.transitiveBarrelFiles,
		typeOnlyImportFiles: res.typeOnlyImportFiles,
		testFilesUsingSymbol: res.testFilesUsingSymbol,
		ambiguities: res.ambiguities,
	});
	const structuredJsonChars = structuredPayload.length;
	const text = deliveredArtifact ?? "";
	const contextChars = text.length;
	const truncatedDuringCompaction = text.includes("[TRUNCATED_DURING_COMPACTION]");

	let parsedFullJson: Record<string, unknown> | null = null;
	if (text.trim().startsWith("{")) {
		try {
			const candidate = JSON.parse(text) as Record<string, unknown>;
			if (candidate && candidate.artifactKind === "authorized_full_structural_impact") {
				parsedFullJson = candidate;
			}
		} catch {
			parsedFullJson = null;
		}
	}

	const deliveredArtifactKind: StructuralContextCoverageReport["deliveredArtifactKind"] =
		deliveredArtifact === null
			? "abstained_none"
			: parsedFullJson !== null
				? "authorized_full_artifact"
				: "compact_brief";

	const linePatterns: Record<Exclude<StructuralContextCategory, "ambiguities">, RegExp> = {
		definitionFiles: /^definitionFiles(?:\s*\([^)]*\))?:\s*(.+)$/,
		intraFileCallers: /^intraFileCallers:\s*(.+)$/,
		directExternalCallerFiles: /^directExternalCallerFiles:\s*(.+)$/,
		directReexporterFiles: /^directReexporterFiles:\s*(.+)$/,
		transitiveCallerFiles: /^transitiveCallerFiles:\s*(.+)$/,
		transitiveBarrelFiles: /^transitiveBarrelFiles:\s*(.+)$/,
		typeOnlyImportFiles: /^typeOnlyImports:\s*(.+)$/,
		testFilesUsingSymbol: /^testFilesUsingSymbol:\s*(.+)$/,
	};

	const categories: StructuralCategoryCoverageDetail[] = [];
	const preservedNonEmptyCategories: StructuralContextCategory[] = [];
	const verifiedEmptyCategories: StructuralContextCategory[] = [];
	const omittedCategories: StructuralContextCategory[] = [];
	const unknownCategories: StructuralContextCategory[] = [];
	const missingRequiredCategories: StructuralContextCategory[] = [];
	const unknownRequiredCategories: StructuralContextCategory[] = [];

	for (const cat of ALL_STRUCTURAL_CONTEXT_CATEGORIES) {
		const req = requiredSet.has(cat);
		const val = getResolverCategoryValue(res, cat);

		if (cat === "typeOnlyImportFiles" && val === null) {
			unknownCategories.push(cat);
			if (req) unknownRequiredCategories.push(cat);
			categories.push({
				category: cat,
				state: "unknown_or_uninspected",
				requiredByMission: req,
				resolverCount: null,
				deliveredPresent: text.includes("typeOnlyImports:") || parsedFullJson !== null,
				detail: "Engine did not inspect type-only imports (`null`, NEVER equated to verified empty `[]`).",
			});
			continue;
		}

		if (cat !== "ambiguities" && !res.ok && res.definitionFiles.length === 0) {
			unknownCategories.push(cat);
			if (req) unknownRequiredCategories.push(cat);
			categories.push({
				category: cat,
				state: "unknown_or_uninspected",
				requiredByMission: req,
				resolverCount: null,
				deliveredPresent: false,
				detail: "Target symbol unresolved; structural graph state unknown.",
			});
			continue;
		}

		if (cat === "ambiguities") {
			const ambOk =
				parsedFullJson !== null
					? typeof (parsedFullJson.ambiguities as Record<string, unknown> | undefined)?.analysisComplete === "boolean"
					: new RegExp(`analysisComplete=${String(res.ambiguities.analysisComplete)}\\b`).test(text) &&
						(res.ambiguities.warnings.length === 0 || text.includes(`warnings: ${res.ambiguities.warnings.join(" ; ")}`));
			if (!ambOk || truncatedDuringCompaction) {
				omittedCategories.push(cat);
				if (req) missingRequiredCategories.push(cat);
				categories.push({
					category: cat,
					state: "omitted_during_compaction",
					requiredByMission: req,
					resolverCount: res.ambiguities.warnings.length,
					deliveredPresent: false,
					detail: "Ambiguity/completeness metadata omitted or truncated in delivered artifact.",
				});
			} else {
				preservedNonEmptyCategories.push(cat);
				categories.push({
					category: cat,
					state: "preserved_non_empty",
					requiredByMission: req,
					resolverCount: res.ambiguities.warnings.length,
					deliveredPresent: true,
					detail: `Preserved analysisComplete=${String(res.ambiguities.analysisComplete)} and ${res.ambiguities.warnings.length} warning(s).`,
				});
			}
			continue;
		}

		const arrVal = Array.isArray(val) ? val : [];
		const canonicalExpected = JSON.stringify(arrVal);
		let deliveredMatches = false;
		let deliveredPresent = false;
		if (parsedFullJson !== null) {
			const jsonKey = cat === "typeOnlyImportFiles" ? "typeOnlyImports" : cat;
			if (jsonKey in parsedFullJson) {
				deliveredPresent = true;
				deliveredMatches = JSON.stringify(parsedFullJson[jsonKey]) === canonicalExpected;
			}
		} else {
			const extracted = extractLineJsonValue(text, linePatterns[cat]);
			if (extracted.found) {
				deliveredPresent = true;
				try {
					deliveredMatches = JSON.stringify(JSON.parse(extracted.raw)) === canonicalExpected;
				} catch {
					deliveredMatches = false;
				}
			}
		}

		if (!deliveredMatches || truncatedDuringCompaction) {
			omittedCategories.push(cat);
			if (req) missingRequiredCategories.push(cat);
			categories.push({
				category: cat,
				state: "omitted_during_compaction",
				requiredByMission: req,
				resolverCount: arrVal.length,
				deliveredPresent,
				detail: `Resolver verified ${arrVal.length} entry/entries for ${cat}, but compacted artifact omitted or truncated it (NEVER interpret omission as empty []).`,
			});
		} else if (arrVal.length === 0) {
			verifiedEmptyCategories.push(cat);
			categories.push({
				category: cat,
				state: "verified_empty",
				requiredByMission: req,
				resolverCount: 0,
				deliveredPresent: true,
				detail: `Verified empty [] explicitly preserved in delivered artifact.`,
			});
		} else {
			preservedNonEmptyCategories.push(cat);
			categories.push({
				category: cat,
				state: "preserved_non_empty",
				requiredByMission: req,
				resolverCount: arrVal.length,
				deliveredPresent: true,
				detail: `All ${arrVal.length} resolved entries preserved identically in delivered artifact.`,
			});
		}
	}

	const preservedCount = preservedNonEmptyCategories.length + verifiedEmptyCategories.length;
	const semanticCoverageRatio = Math.round((preservedCount / ALL_STRUCTURAL_CONTEXT_CATEGORIES.length) * 1000) / 1000;
	const requiredArr = [...requiredSet];
	const preservedRequiredCount = requiredArr.filter(
		(c) => preservedNonEmptyCategories.includes(c) || verifiedEmptyCategories.includes(c),
	).length;
	const requiredCoverageRatio =
		requiredArr.length > 0 ? Math.round((preservedRequiredCount / requiredArr.length) * 1000) / 1000 : 1;

	const unknownDisallowed = unknownRequiredCategories.length > 0 && requirements?.allowUnknownRequiredCategories !== true;
	const sufficientForMission =
		deliveredArtifact !== null &&
		missingRequiredCategories.length === 0 &&
		!unknownDisallowed &&
		!truncatedDuringCompaction;

	const reductionReasons: string[] = [
		"Excluded source file bodies; delivered structured symbol-impact sets only.",
	];
	if (omittedCategories.length > 0) {
		reductionReasons.push(`Omitted categories during compaction: ${omittedCategories.join(", ")}`);
	}
	if (unknownCategories.length > 0) {
		reductionReasons.push(`Engine uninspected/unknown categories preserved distinctly from empty []: ${unknownCategories.join(", ")}`);
	}
	if (truncatedDuringCompaction) {
		reductionReasons.push("Compacted brief hit character limit truncation marker.");
	}

	let recommendedAction: StructuralContextCoverageReport["recommendedAction"] = "deliver_compact_brief";
	if (unknownDisallowed || deliveredArtifact === null) {
		recommendedAction = "abstain_insufficient_context";
	} else if (missingRequiredCategories.length > 0 || truncatedDuringCompaction) {
		recommendedAction = "expand_selectively";
	} else if (deliveredArtifactKind === "authorized_full_artifact") {
		recommendedAction = "deliver_authorized_full_artifact";
	}

	return {
		schemaVersion: 1,
		resolverVersion: STRUCTURAL_RESOLVER_VERSION,
		compressorVersion: STRUCTURAL_BRIEF_COMPRESSOR_VERSION,
		deliveredArtifactKind,
		contextChars,
		structuredJsonChars,
		compactionRatio: structuredJsonChars > 0 ? Math.round((contextChars / structuredJsonChars) * 1000) / 1000 : 1,
		semanticCoverageRatio,
		requiredCoverageRatio,
		truncatedDuringCompaction,
		sufficientForMission,
		categories,
		preservedNonEmptyCategories,
		verifiedEmptyCategories,
		omittedCategories,
		unknownCategories,
		missingRequiredCategories,
		unknownRequiredCategories,
		reductionReasons,
		recommendedAction,
	};
}

export interface StructuralContextDeliveryDecision {
	readonly deliverableText: string | null;
	readonly resolutionAction:
		| "deliver_compact_brief"
		| "expand_selectively"
		| "deliver_authorized_full_artifact"
		| "abstain_insufficient_context";
	readonly coverage: StructuralContextCoverageReport;
	readonly initialCompactCoverage: StructuralContextCoverageReport;
}

/**
 * Selects compact brief when 100% of mission-required categories survive compaction;
 * otherwise selectively expands omitted required categories, falls back to authorized full JSON
 * artifact, or abstains (`deliverableText: null`) when required info is unknown or cannot fit bounds.
 * Never imposes heavyweight full context universally when compact brief already preserves mission info.
 */
export function selectStructuralContextDelivery(
	res: Omit<StructuralImpactResult, "compactContextArtifact" | "costs" | "contextCoverage">,
	requirements?: StructuralMissionContextRequirements,
	options?: StructuralBriefFormatOptions,
): StructuralContextDeliveryDecision {
	const stubRes = {
		...res,
		costs: {
			indexingMs: 0,
			analysisMs: 0,
			contextGeneratedChars: 0,
			estimatedContextTokensCharsDiv4: 0,
			llmTokensUsed: 0 as const,
			additionalSpendUsd: 0 as const,
		},
	};
	const effectiveMaxBrief = options?.maxBriefChars ?? requirements?.maxBriefChars ?? null;
	const initialBrief = formatStructuralImpactBrief(stubRes, {
		omitCategories: options?.omitCategories,
		maxBriefChars: effectiveMaxBrief,
	});
	const initialCoverage = evaluateStructuralContextCoverage(res, initialBrief, requirements);

	// Fast path: compact brief already preserves all required semantics
	if (initialCoverage.sufficientForMission) {
		return {
			deliverableText: initialBrief,
			resolutionAction: "deliver_compact_brief",
			coverage: initialCoverage,
			initialCompactCoverage: initialCoverage,
		};
	}

	// If engine itself lacked required knowledge (unknown_or_uninspected), compaction cannot invent it -> abstain fail-closed!
	if (
		initialCoverage.unknownRequiredCategories.length > 0 &&
		requirements?.allowUnknownRequiredCategories !== true
	) {
		const abstainCov = evaluateStructuralContextCoverage(res, null, requirements);
		return {
			deliverableText: null,
			resolutionAction: "abstain_insufficient_context",
			coverage: abstainCov,
			initialCompactCoverage: initialCoverage,
		};
	}

	// Selective expansion: drop ONLY non-required categories while respecting brief cap (`maxBriefChars` or `hardMaxDeliverableChars`)
	const reqSet = new Set<StructuralContextCategory>(
		requirements?.requiredCategories ?? DEFAULT_MISSION_STRUCTURAL_CATEGORIES,
	);
	const nonRequiredToOmit = ALL_STRUCTURAL_CONTEXT_CATEGORIES.filter((c) => !reqSet.has(c));
	const selectiveBrief = formatStructuralImpactBrief(stubRes, {
		omitCategories: nonRequiredToOmit,
		maxBriefChars: effectiveMaxBrief ?? requirements?.hardMaxDeliverableChars ?? null,
	});
	const selectiveCov = evaluateStructuralContextCoverage(res, selectiveBrief, requirements);
	if (selectiveCov.sufficientForMission) {
		return {
			deliverableText: selectiveBrief,
			resolutionAction: "expand_selectively",
			coverage: {
				...selectiveCov,
				recommendedAction: "expand_selectively",
				reductionReasons: [
					...selectiveCov.reductionReasons,
					`Selectively expanded after compact brief omitted/truncated required categories (${initialCoverage.missingRequiredCategories.join(", ")}).`,
				],
			},
			initialCompactCoverage: initialCoverage,
		};
	}

	// Authorized full structured JSON artifact fallback (without hidden verifiers)
	const fullJson = formatAuthorizedFullStructuralArtifact(res);
	const hardCap = requirements?.hardMaxDeliverableChars ?? null;
	if (hardCap === null || fullJson.length <= hardCap) {
		const fullCov = evaluateStructuralContextCoverage(res, fullJson, requirements);
		if (fullCov.sufficientForMission) {
			return {
				deliverableText: fullJson,
				resolutionAction: "deliver_authorized_full_artifact",
				coverage: fullCov,
				initialCompactCoverage: initialCoverage,
			};
		}
	}

	const abstainCov = evaluateStructuralContextCoverage(res, null, requirements);
	return {
		deliverableText: null,
		resolutionAction: "abstain_insufficient_context",
		coverage: abstainCov,
		initialCompactCoverage: initialCoverage,
	};
}

/**
 * Resolves symbol impact deterministically (0 LLM tokens, $0.00).
 * Keeps CodeGraph JSON + TypeScript AST distinct without making dual verification mandatory.
 */
export function resolveStructuralImpact(request: StructuralImpactRequest): StructuralImpactResult {
	const tStart = Date.now();
	const mode = request.mode ?? "auto";
	const explicitDepth = request.depth;
	const cgDepth = explicitDepth ?? 6;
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
		if (!isSubpath(rootAbs, hintAbs) || escapesThroughLinks(rootAbs, rootReal, hintAbs)) {
			throw new Error(`Rejected out-of-bounds targetFileHint outside workspace boundary: "${targetFileHint}"`);
		}
	}

	if (mode === "codegraph_only" || mode === "auto" || mode === "dual_verify") {
		cgRes = runCodeGraphCliEngine(request.workspacePath, request.targetSymbol, targetFileHint, cgDepth, execFn);
		if (cgRes.codegraphIndexPresent || mode === "codegraph_only") {
			enginesRun.push("codegraph_cli_json");
		}
	}

	const needAst =
		mode === "ast_only" ||
		mode === "dual_verify" ||
		(mode === "auto" &&
			(!cgRes || !cgRes.ok || cgRes.codegraphIndexFresh === false || cgRes.warnings.length > 0 || !cgRes.analysisComplete));

	if (needAst) {
		astRes = runTypeScriptAstEngine(request.workspacePath, request.targetSymbol, targetFileHint, explicitDepth);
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
	if (cgRes?.ok && astRes?.ok && (mode === "dual_verify" || (mode === "auto" && cgRes.codegraphIndexFresh === true))) {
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

	const initialComplete =
		primary.ok &&
		primary.analysisComplete &&
		!primary.truncatedByDepth &&
		dedupWarnings.length === 0 &&
		primary.unresolvedDynamicStringRefs === 0 &&
		primary.dynamicDispatchRefs === 0 &&
		primary.wildcardOrDynamicExports.length === 0 &&
		primary.unresolvedImportsCount === 0 &&
		primary.syntaxErrorsCount === 0 &&
		scanMeta.blockedOutOfBoundsPaths.length === 0;

	const partialBase: Omit<StructuralImpactResult, "compactContextArtifact" | "costs"> = {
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
		typeOnlyImportFiles: primary.typeOnlyImportFiles,
		testFilesUsingSymbol: primary.testFilesUsingSymbol,
		ambiguities: {
			multipleDefinitions: primary.definitionFiles.length > 1 || Boolean(cgRes && cgRes.definitionFiles.length > 1),
			shadowedSameNameCallsIgnored: primary.shadowedSameNameCallsIgnored,
			unresolvedDynamicStringRefs: primary.unresolvedDynamicStringRefs,
			dynamicDispatchRefs: primary.dynamicDispatchRefs,
			unresolvedImportsCount: primary.unresolvedImportsCount,
			syntaxErrorsCount: primary.syntaxErrorsCount,
			truncatedByDepth: primary.truncatedByDepth,
			wildcardOrDynamicExports: primary.wildcardOrDynamicExports,
			warnings: dedupWarnings,
			analysisComplete: initialComplete,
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
			depth: explicitDepth ?? primary.maxHopReached,
			requestedDepth: explicitDepth ?? null,
			maxHopReached: primary.maxHopReached,
			analyzedFilesCount: digestInfo.filesCount,
			analyzedFilesDigestSha256: digestInfo.digestSha256,
			blockedOutOfBoundsPaths: scanMeta.blockedOutOfBoundsPaths,
		},
	};

	const invCheck = verifyStructuralImpactInvariants(partialBase);
	const partial: Omit<StructuralImpactResult, "compactContextArtifact" | "costs"> = {
		...partialBase,
		ambiguities: {
			...partialBase.ambiguities,
			invariantViolations: [...invCheck.violations],
			warnings: [...new Set([...partialBase.ambiguities.warnings, ...invCheck.violations])],
			analysisComplete: invCheck.valid ? partialBase.ambiguities.analysisComplete : false,
		},
		provenance: {
			...partialBase.provenance,
			selfVerificationRecommendedAction: invCheck.recommendedAction,
		},
	};

	const delivery = selectStructuralContextDelivery(
		partial,
		request.missionRequirements,
		{
			omitCategories: request.omitCategoriesForCompaction,
			maxBriefChars: request.maxBriefChars ?? request.missionRequirements?.maxBriefChars ?? null,
		},
	);
	const brief = delivery.deliverableText ?? "";

	return {
		...partial,
		resolverVersion: STRUCTURAL_RESOLVER_VERSION,
		compressorVersion: STRUCTURAL_BRIEF_COMPRESSOR_VERSION,
		contextCoverage: delivery.coverage,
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
			const requiredCategories = Array.isArray(args?.requiredCategories)
				? (args.requiredCategories as StructuralContextCategory[])
				: undefined;
			const maxBriefChars = typeof args?.maxBriefChars === "number" ? args.maxBriefChars : undefined;
			const allowUnknownRequiredCategories =
				typeof args?.allowUnknownRequiredCategories === "boolean"
					? args.allowUnknownRequiredCategories
					: undefined;
			return resolveStructuralImpact({
				workspacePath: options.workspacePath,
				targetSymbol: symbolArg,
				targetFileHint: fileHint,
				depth: options.depth,
				mode: options.mode,
				missionRequirements:
					requiredCategories || maxBriefChars !== undefined || allowUnknownRequiredCategories !== undefined
						? {
								requiredCategories,
								maxBriefChars,
								allowUnknownRequiredCategories,
							}
						: undefined,
				runCodeGraphCli: options.runCodeGraphCli,
			});
		},
	};
}
