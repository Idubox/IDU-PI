/**
 * PODA P07.5 - preserved untrusted candidate checkpoint mechanism.
 *
 * The R5 observer candidate (observer-model.ts) is preserved as an unapproved,
 * untrusted partial candidate with provenance and SHA-256. This module validates
 * an explicit checkpoint directory and can materialize the allowlisted file
 * into a future authorized mission workspace as untrusted input only. It never
 * applies anything to the repository, never executes candidate code, and never
 * reactivates an authorization.
 */
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { scanFileContent } from "../security-scan.js";

export const PODA_UNTRUSTED_CANDIDATE_ALLOWED_PATHS = Object.freeze([
	"src/poda/observer/observer-model.ts",
] as const);

export const PODA_R5_CANDIDATE_ORIGINAL_SHA256 =
	"633e1833caf833d0c994246e49cd6f132f234d73006fe3b5fad3c8c6da2f55fc";

const ALLOWED_IMPORT_PATTERNS: readonly RegExp[] = [
	/^\.\.\/poda-observer-contract\.js$/,
	/^\.\.\/poda-event-journal\.js$/,
];
const FORBIDDEN_API_PATTERNS: readonly RegExp[] = [
	/\brequire\s*\(/,
	/\bimport\s*\(/,
	/\beval\s*\(/,
	/\bnew\s+Function\b/,
	/\bfrom\s+["']node:/,
	/\bfrom\s+["'](?:fs|path|http|https|net|child_process|worker_threads)["']/,
	/\bprocess\./,
	/\bfetch\s*\(/,
];
const ABSOLUTE_PATH_PATTERN =
	/(?:[A-Za-z]:\\|\/(?:home|Users|root|tmp|var|etc)\/)/;

export interface PodaUntrustedCandidateSanitizationReport {
	readonly clean: boolean;
	readonly reasons: readonly string[];
	readonly secretOrSastFindings: readonly {
		readonly ruleId: string;
		readonly category: string;
		readonly severity: string;
		readonly line: number;
	}[];
	readonly checks: readonly string[];
}

export interface PodaUntrustedCandidateCompatibility {
	readonly status: "partial_helpers_only_not_final_acceptance";
	readonly importsAllowed: boolean;
	readonly forbiddenApisAbsent: boolean;
	readonly exportsFound: readonly string[];
	readonly missingRequiredFinalExports: readonly string[];
	readonly note: string;
}

export interface PodaUntrustedCandidateCheckpoint {
	readonly schemaVersion: 1;
	readonly checkpointId: string;
	readonly createdAt: string;
	readonly status: "unapproved_candidate_checkpoint";
	readonly untrusted: true;
	readonly appliedToRepository: false;
	readonly authorizationReactivated: false;
	readonly provenance: {
		readonly runId: string;
		readonly authorizationReference: string;
		readonly sourceMissionDir: string;
		readonly sourceRelativePath: string;
		readonly sourceSha256: string;
		readonly sourceBytes: number;
		readonly preservedEvidenceManifestSha256: string | null;
	};
	readonly allowedPaths: readonly string[];
	readonly sanitization: PodaUntrustedCandidateSanitizationReport;
	readonly compatibility: PodaUntrustedCandidateCompatibility;
	readonly artifactSha256: string;
}

export interface PodaUntrustedCandidateValidationResult {
	readonly valid: boolean;
	readonly reasons: readonly string[];
	readonly checkpoint: PodaUntrustedCandidateCheckpoint | null;
	readonly sourceFile: string | null;
	readonly sourceSha256: string | null;
	readonly sourceContent: string | null;
}

function sha256(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}

function extractImports(content: string): string[] {
	const imports: string[] = [];
	const importPattern = /\bfrom\s+["']([^"']+)["']/g;
	let match: RegExpExecArray | null;
	while ((match = importPattern.exec(content)) !== null) {
		if (match[1]) imports.push(match[1]);
	}
	return imports;
}

function extractExportedFunctions(content: string): string[] {
	const names: string[] = [];
	const pattern = /\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(content)) !== null) {
		if (match[1]) names.push(match[1]);
	}
	return names;
}

export function inspectPodaUntrustedCandidateSource(params: {
	readonly relativePath: string;
	readonly content: string;
}): {
	readonly sanitization: PodaUntrustedCandidateSanitizationReport;
	readonly compatibility: PodaUntrustedCandidateCompatibility;
} {
	const reasons: string[] = [];
	if (!(PODA_UNTRUSTED_CANDIDATE_ALLOWED_PATHS as readonly string[]).includes(params.relativePath)) {
		reasons.push(`path not allowlisted: ${params.relativePath}`);
	}
	const imports = extractImports(params.content);
	const importsAllowed = imports.every((specifier) =>
		ALLOWED_IMPORT_PATTERNS.some((pattern) => pattern.test(specifier)),
	);
	if (!importsAllowed) reasons.push("import outside observer contract/event-journal allowlist");
	const forbiddenHit = FORBIDDEN_API_PATTERNS.find((pattern) => pattern.test(params.content));
	if (forbiddenHit) reasons.push("forbidden API or runtime I/O pattern present");
	if (ABSOLUTE_PATH_PATTERN.test(params.content)) {
		reasons.push("absolute or private filesystem path present in candidate source");
	}
	const findings = scanFileContent(params.relativePath, params.content, {
		includeTests: false,
	});
	for (const finding of findings) reasons.push(`security scan finding: ${finding.ruleId}`);
	const exportsFound = extractExportedFunctions(params.content);
	const requiredFinalExports = [
		"buildObserverView",
		"applyJournalEvent",
		"renderObserverTerminal",
		"renderObserverHtml",
	];
	const missingRequiredFinalExports = requiredFinalExports.filter(
		(name) => !exportsFound.includes(name),
	);
	if (exportsFound.length === 0) reasons.push("no exported helper functions found");
	return {
		sanitization: Object.freeze({
			clean: reasons.length === 0,
			reasons: Object.freeze(reasons),
			secretOrSastFindings: Object.freeze(
				findings.map((finding) =>
					Object.freeze({
						ruleId: finding.ruleId,
						category: finding.category,
						severity: finding.severity,
						line: finding.line,
					}),
				),
			),
			checks: Object.freeze([
				"allowlisted_relative_path_only",
				"observer_contract_and_event_journal_imports_only",
				"no_node_core_network_fs_child_process_require_eval_dynamic_import_process_fetch",
				"no_absolute_or_private_paths",
				"security_scan_file_content_secret_and_sast_rules",
			]),
		}),
		compatibility: Object.freeze({
			status: "partial_helpers_only_not_final_acceptance",
			importsAllowed,
			forbiddenApisAbsent: !forbiddenHit,
			exportsFound: Object.freeze(exportsFound),
			missingRequiredFinalExports: Object.freeze(missingRequiredFinalExports),
			note: "The R5 candidate is a partial helper foundation only; buildObserverView, applyJournalEvent, renderObserverTerminal and renderObserverHtml remain missing and final protected acceptance is not implied.",
		}),
	};
}

export function createPodaUntrustedCandidateCheckpoint(params: {
	readonly sourceFile: string;
	readonly relativePath: string;
	readonly outputDir: string;
	readonly runId: string;
	readonly authorizationReference: string;
	readonly sourceMissionDir: string;
	readonly preservedEvidenceManifestSha256?: string | null;
	readonly createdAt?: string;
	readonly checkpointId?: string;
}): PodaUntrustedCandidateCheckpoint {
	const content = readFileSync(params.sourceFile, "utf8");
	const sourceSha = sha256(Buffer.from(content, "utf8"));
	const inspection = inspectPodaUntrustedCandidateSource({
		relativePath: params.relativePath,
		content,
	});
	if (!inspection.sanitization.clean) {
		throw new Error(
			`candidate checkpoint rejected by sanitization: ${inspection.sanitization.reasons.join("; ")}`,
		);
	}
	const checkpointDir = resolve(params.outputDir);
	const targetFile = resolve(checkpointDir, "files", params.relativePath);
	const filesRoot = resolve(checkpointDir, "files");
	if (!targetFile.startsWith(`${filesRoot}${sep}`)) {
		throw new Error("checkpoint output path traversal rejected");
	}
	mkdirSync(dirname(targetFile), { recursive: true });
	copyFileSync(params.sourceFile, targetFile);
	const payload = {
		schemaVersion: 1 as const,
		checkpointId: params.checkpointId ?? `r5-candidate-${sourceSha.slice(0, 12)}`,
		createdAt: params.createdAt ?? new Date().toISOString(),
		status: "unapproved_candidate_checkpoint" as const,
		untrusted: true as const,
		appliedToRepository: false as const,
		authorizationReactivated: false as const,
		provenance: {
			runId: params.runId,
			authorizationReference: params.authorizationReference,
			sourceMissionDir: params.sourceMissionDir,
			sourceRelativePath: params.relativePath,
			sourceSha256: sourceSha,
			sourceBytes: Buffer.byteLength(content, "utf8"),
			preservedEvidenceManifestSha256: params.preservedEvidenceManifestSha256 ?? null,
		},
		allowedPaths: Object.freeze([...PODA_UNTRUSTED_CANDIDATE_ALLOWED_PATHS]),
		sanitization: inspection.sanitization,
		compatibility: inspection.compatibility,
	};
	const checkpoint = Object.freeze({
		...payload,
		artifactSha256: sha256(JSON.stringify(payload)),
	});
	const manifest = {
		schemaVersion: 1,
		generatedAt: checkpoint.createdAt,
		checkpointId: checkpoint.checkpointId,
		files: [
			{
				path: params.relativePath,
				sha256: sourceSha,
				sizeBytes: Buffer.byteLength(content, "utf8"),
			},
		],
	};
	writeFileSync(
		join(checkpointDir, "checkpoint.json"),
		`${JSON.stringify(checkpoint, null, 2)}\n`,
		"utf8",
	);
	writeFileSync(
		join(checkpointDir, "manifest-sha256.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
		"utf8",
	);
	return checkpoint;
}

export function validatePodaUntrustedCandidateCheckpoint(params: {
	readonly checkpointDir: string;
	readonly expectedSourceSha256?: string | null;
}): PodaUntrustedCandidateValidationResult {
	const reasons: string[] = [];
	const dir = resolve(params.checkpointDir);
	const checkpointPath = join(dir, "checkpoint.json");
	const manifestPath = join(dir, "manifest-sha256.json");
	if (!existsSync(checkpointPath) || !existsSync(manifestPath)) {
		return {
			valid: false,
			reasons: ["checkpoint.json or manifest-sha256.json missing"],
			checkpoint: null,
			sourceFile: null,
			sourceSha256: null,
			sourceContent: null,
		};
	}
	let checkpoint: PodaUntrustedCandidateCheckpoint;
	let manifest: { files?: Array<{ path?: string; sha256?: string; sizeBytes?: number }> };
	try {
		checkpoint = JSON.parse(readFileSync(checkpointPath, "utf8")) as PodaUntrustedCandidateCheckpoint;
		manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof manifest;
	} catch (err) {
		return {
			valid: false,
			reasons: [`checkpoint JSON unreadable: ${err instanceof Error ? err.message : String(err)}`],
			checkpoint: null,
			sourceFile: null,
			sourceSha256: null,
			sourceContent: null,
		};
	}
	if (checkpoint.schemaVersion !== 1) reasons.push("checkpoint schemaVersion mismatch");
	if (checkpoint.status !== "unapproved_candidate_checkpoint") reasons.push("checkpoint status must remain unapproved");
	if (checkpoint.untrusted !== true) reasons.push("checkpoint must remain untrusted");
	if (checkpoint.appliedToRepository !== false) reasons.push("checkpoint must not be applied to repository");
	if (checkpoint.authorizationReactivated !== false) reasons.push("checkpoint must not reactivate authorization");
	const allowed = new Set<string>(checkpoint.allowedPaths ?? []);
	if (
		allowed.size !== PODA_UNTRUSTED_CANDIDATE_ALLOWED_PATHS.length ||
		[...allowed].some((entry) => !(PODA_UNTRUSTED_CANDIDATE_ALLOWED_PATHS as readonly string[]).includes(entry))
	) {
		reasons.push("checkpoint allowedPaths changed");
	}
	const sourceRel = checkpoint.provenance?.sourceRelativePath ?? "";
	if (!allowed.has(sourceRel)) reasons.push("source path is not allowlisted");
	const sourceFile = resolve(dir, "files", sourceRel);
	const filesRoot = resolve(dir, "files");
	if (!sourceFile.startsWith(`${filesRoot}${sep}`) || !existsSync(sourceFile)) {
		reasons.push("checkpoint source file missing or outside allowed files directory");
	}
	let sourceContent: string | null = null;
	let sourceSha: string | null = null;
	if (sourceFile.startsWith(`${filesRoot}${sep}`) && existsSync(sourceFile)) {
		const stat = statSync(sourceFile);
		if (!stat.isFile()) reasons.push("checkpoint source is not a regular file");
		else {
			sourceContent = readFileSync(sourceFile, "utf8");
			sourceSha = sha256(Buffer.from(sourceContent, "utf8"));
			if (sourceSha !== checkpoint.provenance.sourceSha256) reasons.push("checkpoint source sha256 mismatch");
			const manifestEntry = manifest.files?.find((entry) => entry.path === sourceRel);
			if (!manifestEntry || manifestEntry.sha256 !== sourceSha) reasons.push("manifest sha256 mismatch");
			const expected = params.expectedSourceSha256 ?? checkpoint.provenance.sourceSha256;
			if (expected && sourceSha !== expected) reasons.push("expected checkpoint source sha256 mismatch");
			const inspection = inspectPodaUntrustedCandidateSource({
				relativePath: sourceRel,
				content: sourceContent,
			});
			if (!inspection.sanitization.clean) reasons.push(...inspection.sanitization.reasons);
			if (!inspection.compatibility.importsAllowed || !inspection.compatibility.forbiddenApisAbsent) {
				reasons.push("candidate source failed contract compatibility inspection");
			}
			// Ensure no unexpected extra files exist under the checkpoint files directory.
			const collected: string[] = [];
			const walk = (current: string): void => {
				for (const entry of readdirSync(current, { withFileTypes: true })) {
					const abs = join(current, entry.name);
					if (entry.isDirectory()) walk(abs);
					else collected.push(relative(dir, abs).replace(/\\/g, "/"));
				}
			};
			if (existsSync(join(dir, "files"))) walk(join(dir, "files"));
			const expectedFiles = [`files/${sourceRel}`];
			if (JSON.stringify(collected.sort()) !== JSON.stringify(expectedFiles.sort())) {
				reasons.push("checkpoint files directory contains unexpected or missing files");
			}
		}
	}
	return {
		valid: reasons.length === 0,
		reasons: [...new Set(reasons)],
		checkpoint: reasons.length === 0 ? checkpoint : null,
		sourceFile: existsSync(sourceFile) ? sourceFile : null,
		sourceSha256: sourceSha,
		sourceContent,
	};
}

export function materializePodaUntrustedCandidateCheckpoint(params: {
	readonly checkpointDir: string;
	readonly targetWorkspaceDir: string;
	readonly authorized: boolean;
	readonly expectedSourceSha256?: string | null;
}): {
	readonly materialized: true;
	readonly untrusted: true;
	readonly targetFile: string;
	readonly sourceSha256: string;
	readonly appliedToRepository: false;
	readonly executed: false;
} {
	if (params.authorized !== true) {
		throw new Error("materializing an untrusted candidate checkpoint requires explicit future mission authorization");
	}
	const validation = validatePodaUntrustedCandidateCheckpoint({
		checkpointDir: params.checkpointDir,
		expectedSourceSha256: params.expectedSourceSha256,
	});
	if (!validation.valid || !validation.checkpoint || !validation.sourceFile || !validation.sourceSha256) {
		throw new Error(`untrusted candidate checkpoint invalid: ${validation.reasons.join("; ")}`);
	}
	const workspaceRoot = resolve(params.targetWorkspaceDir);
	const targetFile = resolve(
		workspaceRoot,
		validation.checkpoint.provenance.sourceRelativePath,
	);
	if (!targetFile.startsWith(`${workspaceRoot}${sep}`)) {
		throw new Error("target workspace path traversal rejected");
	}
	mkdirSync(dirname(targetFile), { recursive: true });
	copyFileSync(validation.sourceFile, targetFile);
	return Object.freeze({
		materialized: true as const,
		untrusted: true as const,
		targetFile,
		sourceSha256: validation.sourceSha256,
		appliedToRepository: false as const,
		executed: false as const,
	});
}
