import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "./config.js";
import { extractSummaryOutcome } from "./summary.js";
import { ACCOUNT_LIMIT_CLASSES, INCONCLUSIVE_CLASSES } from "./remediations.js";
import type { CliBinaryFingerprint, StructuredErrorClass } from "./types.js";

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

export interface CanaryProbeResult {
	stdout: string;
	exitCode: number | null;
	error?: string;
}

export type CanaryProbeFn = (ctx: {
	harness: string;
	prompt: string;
	fingerprint: CliBinaryFingerprint;
}) => Promise<CanaryProbeResult> | CanaryProbeResult;

export interface VersionCanaryOptions {
	harness: string;
	fingerprint: CliBinaryFingerprint;
	iduHome?: string;
	/** When true, also probes the first time a harness SHA is ever seen. Default: true only when a previous SHA existed, or when explicitly requested. */
	probeOnFirstSeen?: boolean;
	canaryProbe: CanaryProbeFn;
	onQuarantineNeeded?: (event: {
		harness: string;
		cliVersion: string;
		cliBinarySha256: string;
		errorClass: StructuredErrorClass;
		reason: string;
	}) => void;
	onCanaryPassed?: (event: {
		harness: string;
		cliVersion: string;
		cliBinarySha256: string;
		previousSha256?: string;
	}) => void;
	/**
	 * The CLI answered, but its account could not: out of quota, logged out, or the model is not in the plan. The CLI works,
	 * so its version is not quarantined; the account is what waits.
	 */
	onAccountProblem?: (event: { harness: string; errorClass: StructuredErrorClass; reason: string }) => void;
}


export interface VersionCanaryOutcome {
	triggered: boolean;
	passed: boolean;
	quarantineTriggered: boolean;
	previousSha256?: string;
	currentSha256?: string;
	errorClass?: StructuredErrorClass;
	reason?: string;
}

export const CANARY_MINIMAL_PROMPT = "Reply with OK";

function getFingerprintsPath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "cli-fingerprints.json");
}

export function loadFingerprintRegistry(iduHome?: string): FingerprintRegistryDocument {
	const filePath = getFingerprintsPath(iduHome);
	if (!existsSync(filePath)) {
		return { version: 1, harnesses: {} };
	}
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<FingerprintRegistryDocument>;
		if (parsed && typeof parsed === "object" && parsed.harnesses && typeof parsed.harnesses === "object") {
			return {
				version: 1,
				harnesses: parsed.harnesses,
			};
		}
	} catch {
		// Fail-open on corrupt fingerprint cache
	}
	return { version: 1, harnesses: {} };
}

export function saveFingerprintRegistry(doc: FingerprintRegistryDocument, iduHome?: string): void {
	const filePath = getFingerprintsPath(iduHome);
	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
	try {
		renameSync(tmpPath, filePath);
	} catch {
		// Fallback on Windows if rename collides
		writeFileSync(filePath, JSON.stringify(doc, null, 2) + "\n", "utf8");
	}
}

/**
 * Checks whether a CLI executable's SHA-256 changed since its last verified run.
 * If unchanged, returns immediately at $0 without invoking `canaryProbe`.
 * If changed, executes exactly ONE minimal canary ("Reply with OK") and parses
 * stdout through `extractSummaryOutcome()`. Passing updates the registry and
 * triggers `onCanaryPassed` (to auto-release prior version quarantines);
 * failing triggers `onQuarantineNeeded` without recording the broken SHA.
 */
export async function checkAndRunVersionCanary(
	opts: VersionCanaryOptions,
): Promise<VersionCanaryOutcome> {
	const currentSha = opts.fingerprint.cliBinarySha256;
	if (!currentSha) {
		return { triggered: false, passed: true, quarantineTriggered: false };
	}

	const harnessKey = opts.harness.trim().toLowerCase();
	const registry = loadFingerprintRegistry(opts.iduHome);
	const stored = registry.harnesses[harnessKey];
	const cliVersion = opts.fingerprint.cliVersion || "unknown";

	if (stored && stored.cliBinarySha256 === currentSha) {
		return {
			triggered: false,
			passed: true,
			quarantineTriggered: false,
			previousSha256: stored.cliBinarySha256,
			currentSha256: currentSha,
		};
	}

	if (!stored && !opts.probeOnFirstSeen) {
		registry.harnesses[harnessKey] = {
			harness: harnessKey,
			cliBinarySha256: currentSha,
			...(opts.fingerprint.cliVersion ? { cliVersion: opts.fingerprint.cliVersion } : {}),
			...(opts.fingerprint.cliBinaryPath ? { cliBinaryPath: opts.fingerprint.cliBinaryPath } : {}),
			verifiedAt: new Date().toISOString(),
		};
		saveFingerprintRegistry(registry, opts.iduHome);
		return {
			triggered: false,
			passed: true,
			quarantineTriggered: false,
			currentSha256: currentSha,
		};
	}

	let probe: CanaryProbeResult;
	try {
		probe = await opts.canaryProbe({
			harness: harnessKey,
			prompt: CANARY_MINIMAL_PROMPT,
			fingerprint: opts.fingerprint,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		const errorClass: StructuredErrorClass = "SPAWN_FAILED";
		opts.onQuarantineNeeded?.({
			harness: harnessKey,
			cliVersion,
			cliBinarySha256: currentSha,
			errorClass,
			reason: `Version canary threw before producing output: ${msg}`,
		});
		return {
			triggered: true,
			passed: false,
			quarantineTriggered: true,
			previousSha256: stored?.cliBinarySha256,
			currentSha256: currentSha,
			errorClass,
			reason: msg,
		};
	}

	const outcome = extractSummaryOutcome(probe.stdout || "", harnessKey, {
		task: CANARY_MINIMAL_PROMPT,
	});
	const passed =
		probe.exitCode === 0 &&
		!outcome.protocolError &&
		!outcome.anomalyCode &&
		!outcome.emptyOutput;

	if (passed) {
		registry.harnesses[harnessKey] = {
			harness: harnessKey,
			cliBinarySha256: currentSha,
			...(opts.fingerprint.cliVersion ? { cliVersion: opts.fingerprint.cliVersion } : {}),
			...(opts.fingerprint.cliBinaryPath ? { cliBinaryPath: opts.fingerprint.cliBinaryPath } : {}),
			verifiedAt: new Date().toISOString(),
		};
		saveFingerprintRegistry(registry, opts.iduHome);
		opts.onCanaryPassed?.({
			harness: harnessKey,
			cliVersion,
			cliBinarySha256: currentSha,
			previousSha256: stored?.cliBinarySha256,
		});
		return {
			triggered: true,
			passed: true,
			quarantineTriggered: false,
			previousSha256: stored?.cliBinarySha256,
			currentSha256: currentSha,
		};
	}

	const errorClass: StructuredErrorClass =
		outcome.errorClass ?? (probe.exitCode !== 0 ? "NONZERO_EXIT" : "HARNESS_ERROR_ENVELOPE");
	const reason =
		outcome.protocolError ||
		probe.error ||
		`Version canary failed for ${harnessKey}@${cliVersion} (exitCode=${String(probe.exitCode)}, errorClass=${errorClass})`;

	// The account answered, not the CLI's work: nothing is known of this version, so it is neither quarantined nor verified. The
	// account waits, and the next run with another account probes the version again.
	// A provider that is down or a model that is missing may be the CLI's fault or not: the next run probes again.
	if (ACCOUNT_LIMIT_CLASSES.has(errorClass) || INCONCLUSIVE_CLASSES.has(errorClass)) {
		// A model the provider does not give this account is the account's too: that model waits.
		if (ACCOUNT_LIMIT_CLASSES.has(errorClass) || errorClass === "MODEL_NOT_IN_PLAN") opts.onAccountProblem?.({ harness: harnessKey, errorClass, reason });
		return {
			triggered: true,
			passed: false,
			quarantineTriggered: false,
			previousSha256: stored?.cliBinarySha256,
			currentSha256: currentSha,
			errorClass,
			reason,
		};
	}

	opts.onQuarantineNeeded?.({
		harness: harnessKey,
		cliVersion,
		cliBinarySha256: currentSha,
		errorClass,
		reason,
	});

	return {
		triggered: true,
		passed: false,
		quarantineTriggered: true,
		previousSha256: stored?.cliBinarySha256,
		currentSha256: currentSha,
		errorClass,
		reason,
	};
}
