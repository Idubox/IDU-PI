/**
 * PODA v0.1 — executable/build identity binding.
 *
 * The global `idu-pi` shim may point at an older build from main. Real missions
 * must run from the approved worktree build and bind the full revision, build
 * manifest and expected tree state into the activation/authorization artifact.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface PodaBuildIdentity {
	readonly schemaVersion: 1;
	readonly revisionSha: string;
	readonly treeStatus: "clean" | "dirty";
	readonly entryPoint: "dist/src/cli.js";
	readonly entrySha256: string;
	readonly artifactManifestSha256: string;
	readonly buildId: string;
	readonly fileCount: number;
	readonly nodeVersion: string;
	readonly generatedAt: string;
}

export interface PodaExpectedBuildIdentity {
	readonly revisionSha: string;
	readonly buildId: string;
	readonly artifactManifestSha256: string;
	readonly entryPoint: "dist/src/cli.js";
	readonly expectedTreeStatus: "clean";
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function defaultRepoRoot(): string {
	return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function listFiles(root: string, base = root): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) continue;
		const abs = join(root, entry.name);
		if (entry.isDirectory()) out.push(...listFiles(abs, base));
		else if (entry.isFile()) out.push(relative(base, abs).replace(/\\/g, "/"));
	}
	return out.sort();
}

export function collectPodaBuildIdentity(options: {
	readonly repoRoot?: string;
	readonly distSrcDir?: string;
	readonly nowFn?: () => string;
} = {}): PodaBuildIdentity {
	const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot());
	const distSrcDir = resolve(options.distSrcDir ?? join(repoRoot, "dist", "src"));
	const cliEntry = join(distSrcDir, "cli.js");
	if (!existsSync(cliEntry)) {
		throw new Error(`approved worktree build entry missing: ${cliEntry}; run the worktree build explicitly`);
	}
	const revisionSha = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
		encoding: "utf8",
		windowsHide: true,
	}).trim();
	const status = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], {
		encoding: "utf8",
		windowsHide: true,
	});
	const treeStatus: "clean" | "dirty" = status.trim().length === 0 ? "clean" : "dirty";
	const files = listFiles(distSrcDir).filter((file) => file.endsWith(".js"));
	const entries = files.map((file) => {
		const abs = join(distSrcDir, file);
		return {
			path: `dist/src/${file}`,
			sha256: sha256(readFileSync(abs)),
			sizeBytes: statSync(abs).size,
		};
	});
	const artifactManifestSha256 = sha256(JSON.stringify(entries));
	const entrySha256 = sha256(readFileSync(cliEntry));
	const buildId = sha256(`${revisionSha}:${artifactManifestSha256}:${entrySha256}`);
	return {
		schemaVersion: 1,
		revisionSha,
		treeStatus,
		entryPoint: "dist/src/cli.js",
		entrySha256,
		artifactManifestSha256,
		buildId,
		fileCount: entries.length,
		nodeVersion: process.version,
		generatedAt: (options.nowFn ?? (() => new Date().toISOString()))(),
	};
}

export function verifyPodaBuildIdentity(params: {
	readonly expected: PodaExpectedBuildIdentity;
	readonly actual: PodaBuildIdentity;
}): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const e = params.expected;
	const a = params.actual;
	if (!/^[0-9a-f]{40}$/i.test(e.revisionSha)) reasons.push("expected revision SHA is not a 40-hex commit");
	if (!/^[0-9a-f]{64}$/i.test(e.buildId)) reasons.push("expected buildId is not sha256");
	if (!/^[0-9a-f]{64}$/i.test(e.artifactManifestSha256)) {
		reasons.push("expected artifact manifest hash is not sha256");
	}
	if (e.entryPoint !== "dist/src/cli.js") reasons.push("expected entry point must be dist/src/cli.js");
	if (a.revisionSha.toLowerCase() !== e.revisionSha.toLowerCase()) {
		reasons.push("running build revision differs from the approved revision");
	}
	if (a.buildId !== e.buildId) reasons.push("running build identity differs from the approved buildId");
	if (a.artifactManifestSha256 !== e.artifactManifestSha256) {
		reasons.push("loaded artifact manifest differs from the approved manifest");
	}
	if (a.entryPoint !== e.entryPoint) reasons.push("running entry point is not the approved dist/src/cli.js");
	if (e.expectedTreeStatus !== "clean" || a.treeStatus !== "clean") {
		reasons.push(`worktree state is ${a.treeStatus}; the approved tree state must be clean`);
	}
	return { valid: reasons.length === 0, reasons };
}

export function buildIdentityAsExpected(identity: PodaBuildIdentity): PodaExpectedBuildIdentity {
	return {
		revisionSha: identity.revisionSha,
		buildId: identity.buildId,
		artifactManifestSha256: identity.artifactManifestSha256,
		entryPoint: identity.entryPoint,
		expectedTreeStatus: "clean",
	};
}
