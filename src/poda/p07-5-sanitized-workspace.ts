/**
 * PODA v0.1 — bounded sanitized workspace preparation for the first real
 * self-development mission. Copies only the explicit allowlist and refuses to
 * proceed if a secret/PII scan finds anything. The source repository is never
 * reclassified as D0.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
	PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN,
	type PodaSanitizedSelfDevWorkspacePlan,
	validatePodaSanitizedSelfDevWorkspacePlan,
} from "./poda-mission-contract.js";

const SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
	{ name: "private_key_block", regex: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
	{ name: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
	{ name: "github_token", regex: /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
	{ name: "openai_like_key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
	{ name: "bearer_literal", regex: /Bearer\s+[A-Za-z0-9._-]{20,}/ },
	{ name: "assigned_secret", regex: /\b(api[_-]?key|secret|password|token)\b\s*[:=]\s*["'][A-Za-z0-9_./+=-]{16,}["']/i },
];
const PII_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
	{ name: "email_address", regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i },
	{ name: "phone_like", regex: /\+?\b\d{2,3}[-.\s]\d{3}[-.\s]\d{3}[-.\s]\d{2,4}\b/ },
];

export interface PodaSanitizedWorkspaceScanFinding {
	readonly file: string;
	readonly kind: "secret" | "pii";
	readonly pattern: string;
}

export interface PodaSanitizedWorkspaceResult {
	readonly schemaVersion: 1;
	readonly valid: boolean;
	readonly reasons: readonly string[];
	readonly sourceRepoRoot: string;
	readonly outputDir: string;
	readonly plan: PodaSanitizedSelfDevWorkspacePlan;
	readonly copiedFiles: readonly string[];
	readonly missingAllowlistFiles: readonly string[];
	readonly scanFindings: readonly PodaSanitizedWorkspaceScanFinding[];
	readonly derivedDataClass: "D0" | "unassigned";
	readonly copiedFileManifest: Readonly<Record<string, { readonly sha256: string; readonly sizeBytes: number }>>;
}

function scanFile(relativePath: string, text: string): PodaSanitizedWorkspaceScanFinding[] {
	const findings: PodaSanitizedWorkspaceScanFinding[] = [];
	for (const pattern of SECRET_PATTERNS) {
		if (pattern.regex.test(text)) {
			findings.push({ file: relativePath, kind: "secret", pattern: pattern.name });
		}
	}
	for (const pattern of PII_PATTERNS) {
		if (pattern.regex.test(text)) {
			findings.push({ file: relativePath, kind: "pii", pattern: pattern.name });
		}
	}
	return findings;
}

export function buildPodaSanitizedWorkspace(options: {
	readonly sourceRepoRoot: string;
	readonly outputDir: string;
	readonly plan?: PodaSanitizedSelfDevWorkspacePlan;
}): PodaSanitizedWorkspaceResult {
	const plan = options.plan ?? PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN;
	const planValidation = validatePodaSanitizedSelfDevWorkspacePlan(plan);
	const reasons: string[] = [...planValidation.reasons];
	mkdirSync(options.outputDir, { recursive: true });
	const copied: string[] = [];
	const missing: string[] = [];
	const findings: PodaSanitizedWorkspaceScanFinding[] = [];
	const manifest: Record<string, { sha256: string; sizeBytes: number }> = {};
	for (const allow of plan.sourceAllowlist) {
		const source = join(options.sourceRepoRoot, allow);
		if (!existsSync(source)) {
			missing.push(allow);
			continue;
		}
		const stat = statSync(source);
		if (!stat.isFile()) {
			reasons.push(`allowlisted entry is not a regular file: ${allow}`);
			continue;
		}
		const text = readFileSync(source, "utf8");
		findings.push(...scanFile(allow, text));
		const target = join(options.outputDir, allow);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(source, target);
		copied.push(allow);
		manifest[allow] = {
			sha256: createHash("sha256").update(readFileSync(target)).digest("hex"),
			sizeBytes: stat.size,
		};
	}
	if (copied.length === 0) reasons.push("no allowlisted files were copied");
	if (findings.length > 0) reasons.push("secret/PII scan found findings; derived workspace cannot receive D0");
	const report: PodaSanitizedWorkspaceResult = {
		schemaVersion: 1,
		valid: reasons.length === 0 && findings.length === 0,
		reasons: [...new Set(reasons)],
		sourceRepoRoot: options.sourceRepoRoot,
		outputDir: options.outputDir,
		plan,
		copiedFiles: copied,
		missingAllowlistFiles: missing,
		scanFindings: findings,
		derivedDataClass: reasons.length === 0 && findings.length === 0 ? "D0" : "unassigned",
		copiedFileManifest: manifest,
	};
	writeFileSync(
		join(options.outputDir, "..", "sanitized-workspace-report.json"),
		`${JSON.stringify(report, null, 2)}\n`,
		"utf8",
	);
	return report;
}

export function describeSanitizedWorkspace(result: PodaSanitizedWorkspaceResult): string {
	return [
		`sanitized workspace: ${result.valid ? "VALID" : "REJECTED"} (${result.derivedDataClass})`,
		`  source: ${result.sourceRepoRoot}`,
		`  output: ${result.outputDir}`,
		`  copied: ${result.copiedFiles.length} (${result.copiedFiles.map((file) => relative(result.sourceRepoRoot, join(result.sourceRepoRoot, file))).join(", ")})`,
		`  missing: ${result.missingAllowlistFiles.length}`,
		`  scan findings: ${result.scanFindings.length}`,
		`  reasons: ${result.reasons.length === 0 ? "none" : result.reasons.join("; ")}`,
	].join("\n");
}
