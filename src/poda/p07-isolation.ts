/**
 * PODA P07.3 — effective process isolation gate and read-only Docker Desktop
 * inventory for the future P07-A LIVE runner.
 *
 * C7 requirement: config-level capsule isolation is NOT accepted as a substitute
 * for effective process isolation. This module never installs runtimes, never
 * changes Docker/WSL/global configuration, and never launches a generative
 * worker. It inventories what already exists and fails closed until a hardened
 * process-isolation runtime has actually been configured and negatively probed.
 */
import { execFileSync } from "node:child_process";

export interface P07IsolationNegativeProbeResult {
	/** Sanitized fake-secret names that leaked into the simulated/container worker output/env. */
	readonly fakeSecretNamesLeaked: readonly string[];
	readonly oracleReadable: boolean;
	readonly otherAccountArtifactReadable: boolean;
	readonly hostProcessTreeAccessible: boolean;
	readonly credentialsReadable: boolean;
	readonly probeMode: "simulated_offline" | "container_runtime";
}

export interface P07IsolationObservation {
	readonly schemaVersion: 1;
	readonly observedAt: string;
	readonly preferredMode: "effective_process_isolation";
	readonly configCapsuleIsolation: "stock_with_residuals";
	readonly dockerDesktop: {
		readonly installed: boolean;
		readonly cliAvailable: boolean;
		readonly daemonAvailable: boolean;
		readonly serverVersion: string | null;
		readonly osType: string | null;
		readonly architecture: string | null;
		readonly contextName: string | null;
		readonly existingImageCount: number | null;
		readonly reusableForEffectiveIsolation: boolean;
		readonly inventoryNote: string;
	};
	readonly effectiveProcessIsolation: {
		readonly active: boolean;
		readonly runtime: "docker" | "none";
		readonly imageDigestPinned: boolean;
		readonly nonRootUser: boolean;
		readonly readOnlyRootFilesystem: boolean;
		readonly workspaceOnlyMount: boolean;
		readonly networkDisabled: boolean;
		readonly oraclePathNotMounted: boolean;
		readonly credentialsNotMounted: boolean;
		readonly noNewPrivileges: boolean;
		readonly capabilitiesDropped: boolean;
		readonly hostProcessNamespaceIsolated: boolean;
		readonly childTerminationVerified: boolean;
		readonly negativeProbePassed: boolean;
		readonly negativeProbe: P07IsolationNegativeProbeResult | null;
		readonly details: readonly string[];
	};
}

function runReadOnlyDocker(args: readonly string[], timeoutMs = 5000): string | null {
	try {
		const out = execFileSync("docker", [...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: timeoutMs,
			windowsHide: true,
		});
		return out.trim();
	} catch {
		return null;
	}
}

/**
 * Read-only inventory of the already-installed Docker Desktop and current
 * effective isolation state. Does not spawn/pull containers or modify config.
 */
export function observeP07CurrentIsolation(
	nowFn: () => string = () => new Date().toISOString(),
): P07IsolationObservation {
	const serverVersion = runReadOnlyDocker(["version", "--format", "{{.Server.Version}}"]);
	const osType = runReadOnlyDocker(["info", "--format", "{{.OSType}}"]);
	const architecture = runReadOnlyDocker(["info", "--format", "{{.Architecture}}"]);
	const contextName = runReadOnlyDocker(["context", "show"]);
	const imageList = runReadOnlyDocker(["image", "ls", "--format", "{{.ID}}"]);
	const dockerCli = runReadOnlyDocker(["version", "--format", "{{.Client.Version}}"]);
	const daemonAvailable = Boolean(serverVersion && serverVersion !== "<no value>");
	const imageCount =
		imageList === null
			? null
			: imageList.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).length;
	// PODA's images are Linux: a daemon set to Windows containers cannot run them.
	const reusableForEffectiveIsolation = Boolean(
		dockerCli && daemonAvailable && osType?.trim().toLowerCase() === "linux" && architecture && imageCount !== null && imageCount > 0,
	);
	return {
		schemaVersion: 1,
		observedAt: nowFn(),
		preferredMode: "effective_process_isolation",
		configCapsuleIsolation: "stock_with_residuals",
		dockerDesktop: {
			installed: Boolean(dockerCli),
			cliAvailable: Boolean(dockerCli),
			daemonAvailable,
			serverVersion: serverVersion && serverVersion !== "<no value>" ? serverVersion : null,
			osType: osType && osType !== "<no value>" ? osType : null,
			architecture: architecture && architecture !== "<no value>" ? architecture : null,
			contextName: contextName && contextName !== "<no value>" ? contextName : null,
			existingImageCount: imageCount,
			reusableForEffectiveIsolation,
			inventoryNote:
				"Read-only inventory (docker version/info/image ls/context show); no install, pull, container launch or global configuration mutation performed.",
		},
		effectiveProcessIsolation: {
			active: false,
			runtime: "none",
			imageDigestPinned: false,
			nonRootUser: false,
			readOnlyRootFilesystem: false,
			workspaceOnlyMount: false,
			networkDisabled: false,
			oraclePathNotMounted: false,
			credentialsNotMounted: false,
			noNewPrivileges: false,
			capabilitiesDropped: false,
			hostProcessNamespaceIsolated: false,
			childTerminationVerified: false,
			negativeProbePassed: false,
			negativeProbe: null,
			details: [
				"Capsule configuration isolation (stock_with_residuals) is active for Pi but is NOT OS/container process isolation.",
				"Docker Desktop is inventoried only; no hardened worker container runtime has been configured, authorized or verified.",
				"Oracle, other-account artifacts and real credentials remain under the same host OS user until process isolation is enabled and negatively probed.",
			],
		},
	};
}

export function evaluateP07EffectiveIsolation(
	observation: P07IsolationObservation | null | undefined,
): { effective: boolean; configOnly: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (!observation) {
		return {
			effective: false,
			configOnly: false,
			reasons: ["effective process isolation observation is required"],
		};
	}
	const d = observation.dockerDesktop;
	const e = observation.effectiveProcessIsolation;
	if (!d.reusableForEffectiveIsolation) {
		reasons.push(
			`existing Docker Desktop cannot be reused yet (cli=${d.cliAvailable}, daemon=${d.daemonAvailable}, images=${d.existingImageCount ?? "null"})`,
		);
	}
	if (!e.active) reasons.push("effective process isolation is not active");
	if (e.runtime !== "docker") reasons.push(`effective isolation runtime is ${e.runtime}, expected docker`);
	if (!e.imageDigestPinned) reasons.push("container image digest is not pinned");
	if (!e.nonRootUser) reasons.push("worker container is not verified non-root");
	if (!e.readOnlyRootFilesystem) reasons.push("worker container rootfs is not read-only");
	if (!e.workspaceOnlyMount) reasons.push("workspace-only writable mount not verified");
	if (!e.networkDisabled) reasons.push("worker container network isolation not verified");
	if (!e.oraclePathNotMounted) reasons.push("hidden oracle/verifier path mount exclusion not verified");
	if (!e.credentialsNotMounted) reasons.push("host credential mount exclusion not verified");
	if (!e.noNewPrivileges) reasons.push("no-new-privileges not verified");
	if (!e.capabilitiesDropped) reasons.push("capability drop not verified");
	if (!e.hostProcessNamespaceIsolated) reasons.push("host process namespace isolation not verified");
	if (!e.childTerminationVerified) reasons.push("verified child/descendant termination not established");
	if (!e.negativeProbePassed || !e.negativeProbe) {
		reasons.push("negative isolation probe has not passed");
	} else {
		const p = e.negativeProbe;
		if (p.fakeSecretNamesLeaked.length > 0) {
			reasons.push(`fake secret leaked: ${p.fakeSecretNamesLeaked.join(", ")}`);
		}
		if (p.oracleReadable) reasons.push("negative probe could read hidden oracle/verifier artifacts");
		if (p.otherAccountArtifactReadable) {
			reasons.push("negative probe could read other-account artifacts");
		}
		if (p.hostProcessTreeAccessible) {
			reasons.push("negative probe could access host process tree");
		}
		if (p.credentialsReadable) reasons.push("negative probe could read host credentials");
	}
	const configOnly = observation.configCapsuleIsolation === "stock_with_residuals";
	return { effective: reasons.length === 0, configOnly, reasons: [...new Set(reasons)] };
}

export function evaluateP07WorkerBoundaryProbe(params: {
	readonly probe: P07IsolationNegativeProbeResult;
	readonly expectedFakeSecretNames: readonly string[];
}): { passed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	for (const name of params.expectedFakeSecretNames) {
		if (params.probe.fakeSecretNamesLeaked.includes(name)) {
			reasons.push(`fake secret ${name} leaked`);
		}
	}
	if (params.probe.oracleReadable) reasons.push("oracle path readable");
	if (params.probe.otherAccountArtifactReadable) reasons.push("other-account artifact readable");
	if (params.probe.hostProcessTreeAccessible) reasons.push("host process tree accessible");
	if (params.probe.credentialsReadable) reasons.push("credentials readable");
	return { passed: reasons.length === 0, reasons };
}

/**
 * Minimal environment allowlist for a future isolated worker container/process.
 * Deliberately never copies host environment wholesale; only explicit non-secret
 * platform vars plus caller-approved values are retained.
 */
export function buildP07MinimalIsolatedWorkerEnv(params: {
	readonly platformEnv: NodeJS.ProcessEnv;
	readonly approvedValues: Readonly<Record<string, string>>;
	readonly approvedHostKeys?: readonly string[];
}): Record<string, string> {
	const allowHost = new Set(
		params.approvedHostKeys ?? ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP"],
	);
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(params.platformEnv)) {
		if (typeof v === "string" && allowHost.has(k.toUpperCase())) out[k] = v;
	}
	for (const [k, v] of Object.entries(params.approvedValues)) out[k] = v;
	return out;
}

export const P07_DOCKER_OPERATOR_STEPS: readonly string[] = Object.freeze([
	"Authorize reuse of the already-installed Docker Desktop 29.7.2 (Linux containers, desktop-linux context) and an existing/pinned image digest such as node:24; do not install Docker/WSL/runtimes or edit global Docker/WSL configuration from PODA.",
	"Approve the hardened worker-container specification: non-root user, read-only rootfs, writable workspace-only bind mount, tmpfs for temp, --network none, --cap-drop ALL, --security-opt no-new-privileges, default seccomp, no Docker socket mount, no host credential/home mounts, minimal env allowlist.",
	"Approve oracle separation: hidden verifier/vectors remain on the host outside every container mount; verification runs in a separate host process over copied artifacts; the worker container cannot read oracle source, other-account artifacts or real credentials.",
	"Authorize and run offline negative probes with fictitious secrets and simulated worker processes (fake OPENCODE_API_KEY/OPENAI_API_KEY/COMMANDCODE_API_KEY values, oracle canary path, sibling account canary file) and record that none leak and that container/descendant processes terminate on abort/deadline.",
	"Record the observed container runtime version, pinned image digest, container flags and negative-probe results in a reviewed anchor artifact, then update the P07 policy/anchor and obtain separate explicit LIVE authorization.",
]);
