/**
 * Notices that an installed CLI is another one than the last time, and tries it once before it works for PODA.
 *
 * The trial is local (`cli-capabilities.ts`): no model is called and no quota is spent. A CLI without a local check is only noted; its
 * first real task says how it goes. Only a proven hole in the isolation stops the CLI, that version alone.
 */
import { join } from "node:path";
import { blockingChecks, capabilityReportFor, checkCliCapabilities, contractHash, loadCapabilityReports, localCheckSupported, saveCapabilityReport, type CapabilityReport } from "./cli-capabilities.js";
import { getIduHome } from "./config-defaults.js";
import { readJsonFile, writeJsonAtomic } from "./json-file.js";
import type { CliBinaryFingerprint } from "./types.js";

export interface StoredHarnessFingerprint {
	harness: string;
	cliBinarySha256: string;
	cliVersion?: string;
	cliBinaryPath?: string;
	verifiedAt: string;
}

export interface FingerprintRegistryDocument {
	version: 1;
	harnesses: Record<string, StoredHarnessFingerprint>;
}

const registryPath = (iduHome?: string): string => join(iduHome ?? getIduHome(), "cli-fingerprints.json");

export function loadFingerprintRegistry(iduHome?: string): FingerprintRegistryDocument {
	const saved = readJsonFile<Partial<FingerprintRegistryDocument>>(registryPath(iduHome));
	return { version: 1, harnesses: saved?.harnesses && typeof saved.harnesses === "object" ? saved.harnesses : {} };
}

export interface ChangedCliOptions {
	readonly harness: string;
	readonly fingerprint: CliBinaryFingerprint;
	readonly iduHome?: string;
	readonly check?: (harness: string) => Promise<CapabilityReport>;
	readonly onUnsafe?: (event: { harness: string; cliVersion: string; cliBinarySha256: string; reason: string }) => void;
	readonly onSafe?: (event: { harness: string }) => void;
}

/** Two agents that start together wait for the same trial. */
const running = new Map<string, Promise<CapabilityReport>>();

/** Returns the result when the CLI changed and could be tried; null when there was nothing to try. */
export async function checkChangedCli(options: ChangedCliOptions): Promise<CapabilityReport | null> {
	const sha = options.fingerprint.cliBinarySha256;
	if (!sha) return null;
	const harness = options.harness.trim().toLowerCase();
	const version = options.fingerprint.cliVersion;
	const stored = loadFingerprintRegistry(options.iduHome).harnesses[harness];
	const remember = (): void => {
		const doc = loadFingerprintRegistry(options.iduHome);
		doc.harnesses[harness] = {
			harness,
			cliBinarySha256: sha,
			...(version ? { cliVersion: version } : {}),
			...(options.fingerprint.cliBinaryPath ? { cliBinaryPath: options.fingerprint.cliBinaryPath } : {}),
			verifiedAt: new Date().toISOString(),
		};
		writeJsonAtomic(registryPath(options.iduHome), doc);
	};

	const saved = capabilityReportFor(harness, options.fingerprint, options.iduHome);
	// The file that starts Pi or Codex is the same in every version, so the version counts too.
	const sameProgram = stored?.cliBinarySha256 === sha && (!stored.cliVersion || !version || stored.cliVersion === version);
	const earlier = loadCapabilityReports(options.iduHome)[harness];
	const sameContract = !earlier || earlier.contract === contractHash(harness);
	if (sameProgram && sameContract) return null;
	if (!stored || (!saved && !localCheckSupported(harness))) {
		remember();
		return null;
	}

	let report = saved;
	if (!report) {
		const key = `${harness}|${sha}|${version ?? ""}`;
		const pending = running.get(key) ?? (options.check ?? checkCliCapabilities)(harness);
		running.set(key, pending);
		try {
			report = await pending;
		} finally {
			running.delete(key);
		}
		saveCapabilityReport(report, options.iduHome);
	}
	const unsafe = blockingChecks(report);
	if (unsafe.length > 0) {
		// Not remembered as good: it is stopped again until another version, or another check, says otherwise.
		options.onUnsafe?.({ harness, cliVersion: version ?? "unknown", cliBinarySha256: sha, reason: `the local check of ${harness} ${version ?? ""} found that ${unsafe.map((check) => check.detail).join("; ")}`.replace(/\s+/g, " ") });
		return report;
	}
	remember();
	options.onSafe?.({ harness });
	return report;
}
