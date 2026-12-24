// What a run depended on: PODA code, fleet/profile files, mochila, Claude CLI, Node and the frozen learning.
// Only hashes are stored, never the contents of fleet/profile or mochila files.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { unwrapCmdExecutable } from "../../dist/src/cmdline.js";
import { getIduHome, getIduProfilesPath } from "../../dist/src/config-defaults.js";
import { getIduFleetsDir, getIduFleetsRegistryPath, resolveEffectiveFleet } from "../../dist/src/fleets.js";
import { mochilaPath } from "../../dist/src/poda/terminal/mochila.js";
import { REPO_ROOT } from "./common.mjs";
import { sha256File } from "./freeze.mjs";

export const FINGERPRINT_FIELDS = [
	["podaCommit", "commit de PODA (podaCommit)"],
	["podaDirty", "árbol sucio (podaDirty)"],
	["distSrcSha256", "compilado dist/src (distSrcSha256)"],
	["fleetSha256", "flota/perfiles (fleetSha256)"],
	["mochilaSha256", "mochila.json (mochilaSha256)"],
	["claudeVersion", "versión de Claude (claudeVersion)"],
	["nodeVersion", "versión de Node (nodeVersion)"],
	["learningSha256", "aprendizaje congelado (learningSha256)"],
];

function gitText(args) {
	try {
		return execFileSync("git", args, {
			cwd: REPO_ROOT,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
		});
	} catch {
		return null;
	}
}

/** One sha256 over every compiled file under dist/src, sorted by relative path. */
export function hashDistSrc(dir = join(REPO_ROOT, "dist", "src")) {
	if (!existsSync(dir)) return null;
	const hash = createHash("sha256");
	let count = 0;
	const walk = (current) => {
		for (const name of readdirSync(current).sort()) {
			const full = join(current, name);
			let info;
			try {
				info = lstatSync(full);
			} catch {
				continue;
			}
			if (info.isSymbolicLink()) continue;
			if (info.isDirectory()) {
				walk(full);
			} else if (info.isFile()) {
				const rel = relative(dir, full).split(sep).join("/");
				hash.update(rel);
				hash.update("\0");
				hash.update(readFileSync(full));
				hash.update("\n");
				count += 1;
			}
		}
	};
	walk(dir);
	return count > 0 ? hash.digest("hex") : null;
}

function existingFile(path) {
	if (!path) return null;
	try {
		const info = statSync(path);
		return info.isFile() ? path : null;
	} catch {
		return null;
	}
}

/** Fleet/profile files that matter for this workspace: registry, default profiles, local override and effective fleet. */
export function fleetFilesUsed(workspace) {
	const home = getIduHome();
	const found = new Map();
	const add = (label, path) => {
		const file = existingFile(path);
		if (file) found.set(`${label}:${file}`, { label, path: file });
	};
	add("profiles.json", getIduProfilesPath());
	add("fleets.json", getIduFleetsRegistryPath());
	if (workspace) {
		add("proyecto/.idu/profiles.json", join(workspace, ".idu", "profiles.json"));
		add("proyecto/.idu/fleet", join(workspace, ".idu", "fleet"));
	}
	try {
		const effective = resolveEffectiveFleet(workspace ? { workingDir: workspace } : {});
		add(`flota:${effective.fleetName}`, effective.filePath);
	} catch {
		// Without a readable fleet, the files that do exist still count.
	}
	try {
		const fleetsDir = getIduFleetsDir();
		if (existsSync(fleetsDir)) {
			for (const name of readdirSync(fleetsDir).sort()) {
				if (name.endsWith(".json")) add(`flotas/${name}`, join(fleetsDir, name));
			}
		}
	} catch {
		// ignore
	}
	void home;
	return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function hashFleetFiles(workspace) {
	const files = fleetFilesUsed(workspace);
	if (files.length === 0) return null;
	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(relative(REPO_ROOT, file.path).split(sep).join("/"));
		hash.update("\0");
		hash.update(sha256File(file.path));
		hash.update("\n");
	}
	return hash.digest("hex");
}

export function hashMochila() {
	const file = existingFile(mochilaPath(getIduHome()));
	return file ? sha256File(file) : null;
}

export function claudeVersionNow(fakePath, observed = null) {
	if (typeof observed === "string" && observed.trim()) return observed.trim();
	if (fakePath) return null;
	try {
		const real = unwrapCmdExecutable("claude", ["--version"]);
		const text = execFileSync(real.command, real.args, {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const line = String(text).split(/\r?\n/).map((value) => value.trim()).find(Boolean);
		return line ?? null;
	} catch {
		return null;
	}
}

export function runFingerprint({ workspace = null, fakePath = null, claudeVersion = null, learningHash = null } = {}) {
	const commit = gitText(["rev-parse", "HEAD"]);
	const status = gitText(["status", "--porcelain=v1"]);
	return {
		podaCommit: commit ? commit.trim() : null,
		podaDirty: status === null ? null : status.trim().length > 0,
		distSrcSha256: hashDistSrc(),
		fleetSha256: hashFleetFiles(workspace),
		mochilaSha256: hashMochila(),
		claudeVersion: claudeVersionNow(fakePath, claudeVersion),
		nodeVersion: process.version,
		learningSha256: learningHash ?? null,
	};
}
