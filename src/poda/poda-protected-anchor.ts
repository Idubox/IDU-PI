/**
 * PODA P07.4 — protected anchors loaded from an explicitly approved git
 * revision instead of mutable same-branch constants.
 *
 * The caller must pin an approved revision ref + 40-hex SHA and the expected
 * artifact sha256. `main`, `master`, `HEAD` and remote default-branch names are
 * rejected as "approved" sources because those refs move.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const FORBIDDEN_REFS = new Set(["main", "master", "head", "origin/main", "origin/master"]);

export interface PodaProtectedAnchorDescriptor {
	readonly artifactPath: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly anchorArtifactSha256: string;
}

export interface PodaProtectedAnchorLoadResult {
	readonly loaded: boolean;
	readonly source: "approved_protected_revision" | "same_branch_or_invalid";
	readonly descriptor: PodaProtectedAnchorDescriptor | null;
	readonly artifactSha256: string | null;
	readonly sizeBytes: number | null;
	readonly reasons: readonly string[];
}

export function validatePodaProtectedAnchorDescriptor(
	descriptor: PodaProtectedAnchorDescriptor,
): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const ref = descriptor.approvedRevisionRef?.trim() ?? "";
	if (!ref) reasons.push("approvedRevisionRef missing");
	else if (FORBIDDEN_REFS.has(ref.toLowerCase())) {
		reasons.push(
			`approvedRevisionRef "${ref}" is a mutable branch/HEAD reference and cannot protect anchors`,
		);
	}
	if (!SHA40.test(descriptor.approvedRevisionSha ?? "")) {
		reasons.push("approvedRevisionSha must be a real 40-hex commit SHA");
	}
	const path = descriptor.artifactPath?.trim() ?? "";
	if (!path) reasons.push("anchor artifactPath missing");
	else if (path.startsWith("/") || /^[a-z]:/i.test(path) || path.split(/[\\/]/).includes("..")) {
		reasons.push("anchor artifactPath must be repository-relative without traversal");
	}
	if (!SHA64.test(descriptor.anchorArtifactSha256 ?? "")) {
		reasons.push("anchorArtifactSha256 must be a sha256 hex digest");
	}
	return { valid: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function loadPodaProtectedAnchorFromRevision(params: {
	readonly repoRoot: string;
	readonly descriptor: PodaProtectedAnchorDescriptor;
}): PodaProtectedAnchorLoadResult {
	const validation = validatePodaProtectedAnchorDescriptor(params.descriptor);
	if (!validation.valid) {
		return {
			loaded: false,
			source: "same_branch_or_invalid",
			descriptor: null,
			artifactSha256: null,
			sizeBytes: null,
			reasons: validation.reasons,
		};
	}
	const d = params.descriptor;
	try {
		const bytes = execFileSync(
			"git",
			["-C", params.repoRoot, "show", "--no-textconv", `${d.approvedRevisionSha}:${d.artifactPath}`],
			{
				stdio: ["ignore", "pipe", "pipe"],
				maxBuffer: 8 * 1024 * 1024,
				timeout: 10_000,
				windowsHide: true,
			},
		);
		const actualSha = createHash("sha256").update(bytes).digest("hex");
		if (actualSha !== d.anchorArtifactSha256.toLowerCase()) {
			return {
				loaded: false,
				source: "same_branch_or_invalid",
				descriptor: null,
				artifactSha256: actualSha,
				sizeBytes: bytes.length,
				reasons: [
					`approved revision artifact sha256 mismatch: expected ${d.anchorArtifactSha256}, got ${actualSha}`,
				],
			};
		}
		return {
			loaded: true,
			source: "approved_protected_revision",
			descriptor: d,
			artifactSha256: actualSha,
			sizeBytes: bytes.length,
			reasons: [],
		};
	} catch (err) {
		return {
			loaded: false,
			source: "same_branch_or_invalid",
			descriptor: null,
			artifactSha256: null,
			sizeBytes: null,
			reasons: [
				`approved anchor artifact unavailable from pinned revision: ${err instanceof Error ? err.message : String(err)}`,
			],
		};
	}
}

export function computePodaAnchorFileSha256FromGit(
	repoRoot: string,
	revisionSha: string,
	artifactPath: string,
): string | null {
	if (!SHA40.test(revisionSha) || !artifactPath?.trim()) return null;
	try {
		const bytes = execFileSync(
			"git",
			["-C", repoRoot, "show", "--no-textconv", `${revisionSha}:${artifactPath}`],
			{ stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024, timeout: 10_000, windowsHide: true },
		);
		return createHash("sha256").update(bytes).digest("hex");
	} catch {
		return null;
	}
}
