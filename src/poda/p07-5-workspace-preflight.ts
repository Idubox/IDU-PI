/**
 * PODA v0.1 — workspace build preflight.
 *
 * Proves the sanitized observer workspace plus the read-only approved
 * dependency mount can execute the same TypeScript build used by the verifier
 * and the mission. It does not create the observer implementation.
 */
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { removeLab, runDocker, type Docker } from "../lab.js";
import {
	buildP07HardenedDockerCreateArgs,
	resolveP07ImmutableLocalImage,
	type P07ImmutableLocalImage,
} from "./p07-docker-isolation.js";

export interface PodaWorkspaceBuildPreflightEvidence {
	readonly schemaVersion: 1;
	readonly workspaceDir: string;
	readonly dependencySourceDir: string;
	readonly dependencyPresent: boolean;
	readonly image: P07ImmutableLocalImage;
	readonly containerName: string;
	readonly exitCode: number | null;
	readonly buildPassed: boolean;
	readonly inspect: {
		readonly user: string;
		readonly networkMode: string;
		readonly readonlyRootfs: boolean;
		readonly capDropAll: boolean;
		readonly noNewPrivileges: boolean;
		readonly mounts: readonly { destination: string; readOnly: boolean }[];
	} | null;
	readonly containerRemoved: boolean;
	readonly leftoversFound: boolean;
	readonly baseFiles: readonly string[];
}

function listFiles(root: string, base = root): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) continue;
		const abs = join(root, entry.name);
		if (entry.isDirectory()) out.push(...listFiles(abs, base));
		else if (entry.isFile()) out.push(abs.slice(base.length + 1).replace(/\\/g, "/"));
	}
	return out.sort();
}

export async function runPodaObserverWorkspacePreflight(options: {
	readonly workspaceDir: string;
	readonly dependencySourceDir: string;
	readonly missionDir: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
}): Promise<PodaWorkspaceBuildPreflightEvidence> {
	const docker = options.docker ?? runDocker;
	const dependencyPresent = existsSync(join(options.dependencySourceDir, "typescript", "bin", "tsc"));
	if (!existsSync(options.workspaceDir)) throw new Error(`workspace missing: ${options.workspaceDir}`);
	const preflightRoot = join(options.missionDir, "workspace-preflight");
	mkdirSync(preflightRoot, { recursive: true });
	const buildWorkspace = join(preflightRoot, "workspace");
	cpSync(options.workspaceDir, buildWorkspace, { recursive: true });
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const runId = `p07-5-preflight-${randomUUID().slice(0, 8)}`;
	const containerName = `poda-p07-5-preflight-${runId}`;
	let exitCode: number | null = null;
	let inspect: PodaWorkspaceBuildPreflightEvidence["inspect"] = null;
	let containerRemoved = false;
	let leftovers: string[] = [];
	try {
		const created = await docker(
			buildP07HardenedDockerCreateArgs({
				name: containerName,
				runId,
				imageRef: image.immutableRef,
				mounts: [
					{ source: buildWorkspace, target: "/workspace", readOnly: false },
					...(dependencyPresent
						? [{ source: options.dependencySourceDir, target: "/workspace/node_modules", readOnly: true }]
						: []),
				],
				command: ["node", "node_modules/typescript/bin/tsc", "-p", "tsconfig.json"],
				tmpfsSizeMb: 32,
				pidsLimit: 64,
				memoryMb: 512,
				cpus: 1,
			}),
		);
		if (created.code !== 0) throw new Error(`preflight container create failed: ${created.out.slice(-500)}`);
		const rawInspect = await docker(["inspect", containerName]);
		if (rawInspect.code === 0) {
			try {
				const parsed = JSON.parse(rawInspect.out) as Array<Record<string, unknown>>;
				const container = parsed[0] ?? {};
				const config = (container.Config ?? {}) as Record<string, unknown>;
				const host = (container.HostConfig ?? {}) as Record<string, unknown>;
				const mounts = Array.isArray(container.Mounts)
					? (container.Mounts as Array<Record<string, unknown>>)
					: [];
				inspect = {
					user: String(config.User ?? ""),
					networkMode: String(host.NetworkMode ?? ""),
					readonlyRootfs: host.ReadonlyRootfs === true,
					capDropAll:
						Array.isArray(host.CapDrop) &&
						(host.CapDrop as unknown[]).some((value) => String(value).toUpperCase() === "ALL"),
					noNewPrivileges:
						Array.isArray(host.SecurityOpt) &&
						(host.SecurityOpt as unknown[]).some((value) => /no-new-privileges/i.test(String(value))),
					mounts: mounts.map((mount) => ({
						destination: String(mount.Destination ?? ""),
						readOnly: mount.RW === false,
					})),
				};
			} catch {
				inspect = null;
			}
		}
		const started = await docker(["start", "-a", containerName]);
		exitCode = started.code;
	} finally {
		await docker(["rm", "-f", containerName]).catch(() => {});
		const after = await docker(["inspect", containerName]);
		containerRemoved = after.code !== 0;
		await removeLab(runId, docker).catch(() => {});
		const left = await docker(["ps", "-aq", "--filter", `label=idu-lab=${runId}`]);
		leftovers = left.code === 0 ? left.out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
	}
	return {
		schemaVersion: 1,
		workspaceDir: options.workspaceDir,
		dependencySourceDir: options.dependencySourceDir,
		dependencyPresent,
		image,
		containerName,
		exitCode,
		buildPassed: exitCode === 0,
		inspect,
		containerRemoved,
		leftoversFound: leftovers.length > 0,
		baseFiles: listFiles(buildWorkspace).filter((file) => !file.startsWith("dist/")),
	};
}
