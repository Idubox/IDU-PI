/**
 * PODA P07.3 — observable host-control measurement for the P07-A LIVE gate.
 *
 * C5 replaces declarative booleans with observable probes that never mutate
 * global configuration or trigger CLI self-updates:
 * - Pi/CommandCode versions are read from installed package metadata, never by
 *   invoking `pi`/`commandcode --version` (CommandCode can self-update on start).
 * - CommandCode config/auth presence is fingerprinted without persisting secrets.
 * - Worker credential-env isolation is checked against the actual process env.
 * - Effective isolation comes from the read-only Docker/process-isolation probe.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkP06WorkerEnvCredentialIsolation } from "./p06-runner.js";
import { resolvePilotsPiPackageDir } from "./pi-pilots.js";
import {
	observeP07CurrentIsolation,
	type P07IsolationObservation,
} from "./p07-isolation.js";

export interface P07ObservedComponentVersion {
	readonly observed: boolean;
	readonly version: string | null;
	readonly source: string | null;
	readonly error: string | null;
}

export interface P07LiveHostContext {
	readonly schemaVersion: 1;
	readonly observedAt: string;
	readonly observedHeadCommitSha: string | null;
	readonly headCommitObservationError: string | null;
	readonly piVersion: P07ObservedComponentVersion;
	readonly commandCodeCliVersion: P07ObservedComponentVersion;
	readonly commandCodeConfig: {
		readonly observed: boolean;
		readonly sha256: string | null;
		readonly source: string;
		readonly error: string | null;
	};
	readonly commandCodeCredential: {
		readonly available: boolean;
		readonly source: string;
		readonly parentEnvHasCommandCodeApiKey: boolean;
	};
	readonly credentialEnvIsolation: {
		readonly isolated: boolean;
		readonly forbiddenKeysDetected: readonly string[];
	};
	readonly isolation: P07IsolationObservation;
}

function readPackageVersionFromNodeModules(
	nodeModulesDir: string,
	packageName: string,
): P07ObservedComponentVersion {
	const packageJsonPath = join(nodeModulesDir, ...packageName.split("/"), "package.json");
	if (!existsSync(packageJsonPath)) {
		return {
			observed: false,
			version: null,
			source: null,
			error: `package ${packageName} not found in ${nodeModulesDir}`,
		};
	}
	try {
		const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
			name?: unknown;
			version?: unknown;
		};
		if (parsed.name !== packageName || typeof parsed.version !== "string" || !parsed.version.trim()) {
			return {
				observed: false,
				version: null,
				source: null,
				error: `invalid package metadata for ${packageName}`,
			};
		}
		return {
			observed: true,
			version: parsed.version.trim(),
			source: nodeModulesDir,
			error: null,
		};
	} catch (err) {
		return {
			observed: false,
			version: null,
			source: null,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function globalNodeModulesCandidates(): string[] {
	const candidates: string[] = [];
	if (process.env.APPDATA) {
		candidates.push(join(process.env.APPDATA, "npm", "node_modules"));
	}
	const home = homedir();
	candidates.push(
		join(home, "AppData", "Roaming", "npm", "node_modules"),
		join(home, ".npm-global", "lib", "node_modules"),
		"/usr/local/lib/node_modules",
		"/usr/lib/node_modules",
	);
	return [...new Set(candidates)];
}

export function observeP07PiVersionWithoutUpdating(): P07ObservedComponentVersion {
	try {
		const packageDir = resolvePilotsPiPackageDir();
		const parsed = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
			name?: unknown;
			version?: unknown;
		};
		if (parsed.name !== "@earendil-works/pi-coding-agent" || typeof parsed.version !== "string" || !parsed.version.trim()) {
			return {
				observed: false,
				version: null,
				source: null,
				error: `invalid package metadata for @earendil-works/pi-coding-agent in ${packageDir}`,
			};
		}
		return { observed: true, version: parsed.version.trim(), source: packageDir, error: null };
	} catch (err) {
		return {
			observed: false,
			version: null,
			source: null,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function observeP07CommandCodeCliVersionWithoutUpdating(): P07ObservedComponentVersion {
	const errors: string[] = [];
	for (const nodeModules of globalNodeModulesCandidates()) {
		const result = readPackageVersionFromNodeModules(nodeModules, "command-code");
		if (result.observed) return result;
		if (result.error) errors.push(result.error);
	}
	return {
		observed: false,
		version: null,
		source: null,
		error: errors.join("; ") || "CommandCode CLI package metadata not found",
	};
}

export function observeP07CommandCodeConfigFingerprint(homeDir = homedir()): {
	observed: boolean;
	sha256: string | null;
	source: string;
	error: string | null;
} {
	const source = "~/.commandcode/config.json";
	const configPath = join(homeDir, ".commandcode", "config.json");
	if (!existsSync(configPath)) {
		return { observed: false, sha256: null, source, error: "config file not found" };
	}
	try {
		const bytes = readFileSync(configPath);
		return {
			observed: true,
			sha256: createHash("sha256").update(bytes).digest("hex"),
			source,
			error: null,
		};
	} catch (err) {
		return {
			observed: false,
			sha256: null,
			source,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function observeP07CommandCodeCredentialPresence(homeDir = homedir()): {
	available: boolean;
	source: string;
	parentEnvHasCommandCodeApiKey: boolean;
} {
	const source = "~/.commandcode/auth.json (in-memory presence check only; no secret persisted)";
	const authPath = join(homeDir, ".commandcode", "auth.json");
	let available = false;
	if (existsSync(authPath)) {
		try {
			const parsed = JSON.parse(readFileSync(authPath, "utf8")) as { apiKey?: unknown };
			available = typeof parsed.apiKey === "string" && parsed.apiKey.trim().length > 0;
		} catch {
			available = false;
		}
	}
	return {
		available,
		source,
		parentEnvHasCommandCodeApiKey: Boolean(process.env.COMMANDCODE_API_KEY),
	};
}

export function observeP07HeadCommitSha(cwd = process.cwd()): {
	sha: string | null;
	error: string | null;
} {
	try {
		const out = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
			windowsHide: true,
		}).trim();
		if (!/^[0-9a-f]{40}$/i.test(out)) {
			return { sha: null, error: `unexpected git rev-parse output: ${out.slice(0, 80)}` };
		}
		return { sha: out.toLowerCase(), error: null };
	} catch (err) {
		return {
			sha: null,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export interface P07LiveHostTurnFingerprint {
	readonly schemaVersion: 1;
	readonly observedAt: string;
	readonly piVersion: P07ObservedComponentVersion;
	readonly commandCodeCliVersion: P07ObservedComponentVersion;
	readonly commandCodeConfig: P07LiveHostContext["commandCodeConfig"];
	readonly commandCodeCredentialAvailable: boolean;
	readonly credentialEnvIsolation: P07LiveHostContext["credentialEnvIsolation"];
}

/**
 * Lightweight per-turn host identity/config/credential fingerprint (package
 * metadata + config hash + env isolation; no Docker inventory, no spawn).
 */
export function captureP07LiveHostTurnFingerprint(observedAt: string): P07LiveHostTurnFingerprint {
	const envIsolation = checkP06WorkerEnvCredentialIsolation(process.env);
	return {
		schemaVersion: 1,
		observedAt,
		piVersion: observeP07PiVersionWithoutUpdating(),
		commandCodeCliVersion: observeP07CommandCodeCliVersionWithoutUpdating(),
		commandCodeConfig: observeP07CommandCodeConfigFingerprint(),
		commandCodeCredentialAvailable: observeP07CommandCodeCredentialPresence().available,
		credentialEnvIsolation: {
			isolated: envIsolation.isolated,
			forbiddenKeysDetected: envIsolation.forbiddenKeysDetected,
		},
	};
}

export function compareP07LiveHostTurnFingerprints(
	before: P07LiveHostTurnFingerprint,
	after: P07LiveHostTurnFingerprint,
): { consistent: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const compare = (field: string, a: unknown, b: unknown) => {
		if (JSON.stringify(a) !== JSON.stringify(b)) {
			reasons.push(`host identity/config/credential field changed during turn: ${field}`);
		}
	};
	compare("piVersion.version", before.piVersion.version, after.piVersion.version);
	compare(
		"piVersion.observed",
		before.piVersion.observed,
		after.piVersion.observed,
	);
	compare(
		"commandCodeCliVersion.version",
		before.commandCodeCliVersion.version,
		after.commandCodeCliVersion.version,
	);
	compare("commandCodeConfig.sha256", before.commandCodeConfig.sha256, after.commandCodeConfig.sha256);
	compare(
		"commandCodeCredentialAvailable",
		before.commandCodeCredentialAvailable,
		after.commandCodeCredentialAvailable,
	);
	compare(
		"credentialEnvIsolation",
		before.credentialEnvIsolation,
		after.credentialEnvIsolation,
	);
	return { consistent: reasons.length === 0, reasons };
}

/**
 * Production host observation. Takes only the observed timestamp; no collector,
 * clock, transport or fixture injection is accepted here.
 */
export function observeP07LiveHostContext(observedAt: string): P07LiveHostContext {
	const head = observeP07HeadCommitSha();
	const envIsolation = checkP06WorkerEnvCredentialIsolation(process.env);
	return {
		schemaVersion: 1,
		observedAt,
		observedHeadCommitSha: head.sha,
		headCommitObservationError: head.error,
		piVersion: observeP07PiVersionWithoutUpdating(),
		commandCodeCliVersion: observeP07CommandCodeCliVersionWithoutUpdating(),
		commandCodeConfig: observeP07CommandCodeConfigFingerprint(),
		commandCodeCredential: observeP07CommandCodeCredentialPresence(),
		credentialEnvIsolation: {
			isolated: envIsolation.isolated,
			forbiddenKeysDetected: envIsolation.forbiddenKeysDetected,
		},
		isolation: observeP07CurrentIsolation(() => observedAt),
	};
}
