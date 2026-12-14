/**
 * P06-CLAUDE C5 whole-process sandbox availability and profile contract.
 *
 * Official docs distinguish the sandboxed Bash tool (commands only, not built-in
 * tools/MCP/hooks, not a security boundary; unsupported on native Windows) from
 * whole-process isolation: sandbox runtime (srt, Linux/WSL2/macOS), containers,
 * or VMs. This module never installs or starts infrastructure; it evaluates
 * observed availability and fails closed unless a whole-process mechanism plus
 * tested deny profile exists for both arms equivalently.
 */

export const P06_CLAUDE_C5_SANDBOX_DOC_REFS = Object.freeze({
	sandboxing: "https://code.claude.com/docs/en/sandboxing",
	sandboxEnvironments: "https://code.claude.com/docs/en/sandbox-environments",
});

export const P06_CLAUDE_SANDBOX_REQUIREMENTS = Object.freeze({
	wholeProcessIsolationRequired: true,
	bashSandboxIsNotSufficient: true,
	mustCover: Object.freeze(["claude_process", "built_in_file_tools", "mcp_servers", "hooks", "child_processes"]),
	mustDenyReach: Object.freeze([
		"hidden_oracle",
		"foreign_provider_credentials",
		"other_arm_workspace",
		"other_arm_engram",
		"host_home_secrets",
	]),
	allowedWriteRootsOnly: Object.freeze(["run_workspace", "minimal_run_scoped_claude_config", "run_scoped_tmp"]),
	networkDefaultDenyWithAllowlist: true,
	equivalentProfileBothArms: true,
	nonGenerativeNegativeProbeRequired: true,
	mechanismsConsidered: Object.freeze(["sandbox_runtime_srt_linux_wsl2", "docker_container", "custom_container", "vm"]),
	notAccepted: Object.freeze(["bash_sandbox_only"]),
	liveBlockedUntilReady: true,
});

export type P06ClaudeWholeProcessSandboxMechanism =
	| "sandbox_runtime_srt_linux_wsl2"
	| "docker_container"
	| "custom_container"
	| "vm";

export interface P06ClaudeSandboxObservation {
	observedAt: string;
	platform: string;
	wsl2: {
		installed: boolean;
		defaultVersion: number | null;
		defaultDistro: string | null;
		generalLinuxDistroAvailable: boolean;
	};
	docker: {
		cliInstalled: boolean;
		desktopInstalled: boolean;
		daemonRunning: boolean;
	};
	sandboxRuntime: {
		cliInstalled: boolean;
		betaResearchPreview: true;
		windowsNativeSupported: false;
	};
	windowsSandboxAvailable: boolean;
	otherContainerOrVmReady: boolean;
	idupiCapsuleMechanismAvailable: boolean;
}

export function selectP06ClaudeMinimalSandboxMechanism(observed: P06ClaudeSandboxObservation): {
	mechanismAvailable: boolean;
	minimalMechanism: P06ClaudeWholeProcessSandboxMechanism | null;
	liveEligible: false;
	failures: string[];
	diagnostics: string[];
} {
	const failures: string[] = [];
	const diagnostics: string[] = [];
	if (observed.sandboxRuntime.cliInstalled) {
		if (observed.wsl2.generalLinuxDistroAvailable || observed.platform !== "win32") {
			return {
				mechanismAvailable: true,
				minimalMechanism: "sandbox_runtime_srt_linux_wsl2",
				liveEligible: false,
				failures: [],
				diagnostics: [
					"sandbox runtime (srt) installed; whole-process profile and negative probes still required before LIVE.",
				],
			};
		}
		failures.push("sandbox_runtime_installed_without_general_linux_wsl2_distro");
	} else {
		failures.push("sandbox_runtime_srt_not_installed");
	}
	if (observed.docker.cliInstalled && observed.docker.daemonRunning) {
		diagnostics.push(
			"Docker engine reachable; container path possible only after a dedicated non-root container/profile and negative probes are authorized and validated.",
		);
		return {
			mechanismAvailable: true,
			minimalMechanism: "docker_container",
			liveEligible: false,
			failures,
			diagnostics,
		};
	}
	if (observed.docker.cliInstalled && !observed.docker.daemonRunning) {
		failures.push("docker_cli_present_but_daemon_not_running");
	} else if (!observed.docker.cliInstalled) {
		failures.push("docker_cli_not_installed");
	}
	if (!observed.wsl2.generalLinuxDistroAvailable) {
		failures.push("no_general_linux_wsl2_distro_available");
	}
	if (!observed.windowsSandboxAvailable) failures.push("windows_sandbox_not_available");
	if (!observed.otherContainerOrVmReady) failures.push("no_other_container_or_vm_ready");
	if (!observed.wsl2.installed) failures.push("wsl2_not_installed");
	failures.push("sandboxed_bash_tool_is_not_whole_process_isolation");
	failures.push("idupi_capsule_mechanism_is_config_level_not_os_whole_process_sandbox");
	diagnostics.push(
		"Observed infrastructure does not provide a ready whole-process sandbox for Claude process + MCP + hooks + descendants.",
	);
	return {
		mechanismAvailable: false,
		minimalMechanism: null,
		liveEligible: false,
		failures: [...new Set(failures)],
		diagnostics,
	};
}

export interface P06ClaudeSandboxProfile {
	mechanism: P06ClaudeWholeProcessSandboxMechanism | "bash_sandbox_only";
	arm: "traditional" | "poda";
	wholeProcessIsolation: boolean;
	coversClaudeProcess: boolean;
	coversMcpServers: boolean;
	coversHooks: boolean;
	coversDescendants: boolean;
	deniesOraclePath: boolean;
	deniesForeignCredentials: boolean;
	deniesOtherArmWorkspace: boolean;
	deniesOtherArmEngram: boolean;
	deniesHostHomeSecrets: boolean;
	writeRootsLimitedToRunWorkspaceConfigAndTmp: boolean;
	networkDefaultDeny: boolean;
	networkAllowlistConfigured: boolean;
	nonGenerativeNegativeProbeExecuted: boolean;
	nonGenerativeNegativeProbePassed: boolean;
	probeEvidenceRef: string | null;
}

export function evaluateP06ClaudeWholeProcessSandboxProfile(profile: P06ClaudeSandboxProfile): {
	eligible: boolean;
	failures: string[];
} {
	const failures: string[] = [];
	const boolChecks: Array<[string, boolean]> = [
		["mechanism_not_bash_sandbox_only", profile.mechanism !== "bash_sandbox_only"],
		["whole_process_isolation", profile.wholeProcessIsolation],
		["covers_claude_process", profile.coversClaudeProcess],
		["covers_mcp_servers", profile.coversMcpServers],
		["covers_hooks", profile.coversHooks],
		["covers_descendants", profile.coversDescendants],
		["denies_oracle_path", profile.deniesOraclePath],
		["denies_foreign_credentials", profile.deniesForeignCredentials],
		["denies_other_arm_workspace", profile.deniesOtherArmWorkspace],
		["denies_other_arm_engram", profile.deniesOtherArmEngram],
		["denies_host_home_secrets", profile.deniesHostHomeSecrets],
		["write_roots_limited", profile.writeRootsLimitedToRunWorkspaceConfigAndTmp],
		["network_default_deny", profile.networkDefaultDeny],
		["network_allowlist_configured", profile.networkAllowlistConfigured],
		["negative_probe_executed", profile.nonGenerativeNegativeProbeExecuted],
		["negative_probe_passed", profile.nonGenerativeNegativeProbePassed],
		["probe_evidence_ref_present", typeof profile.probeEvidenceRef === "string" && profile.probeEvidenceRef.trim().length > 0],
	];
	for (const [name, ok] of boolChecks) {
		if (!ok) failures.push(name);
	}
	return { eligible: failures.length === 0, failures };
}

export function verifyP06ClaudeSandboxArmEquivalence(
	a: P06ClaudeSandboxProfile,
	b: P06ClaudeSandboxProfile,
): { equivalent: boolean; eligible: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const evalA = evaluateP06ClaudeWholeProcessSandboxProfile(a);
	const evalB = evaluateP06ClaudeWholeProcessSandboxProfile(b);
	if (!evalA.eligible) reasons.push(`armA profile not eligible: ${evalA.failures.join(",")}`);
	if (!evalB.eligible) reasons.push(`armB profile not eligible: ${evalB.failures.join(",")}`);
	const comparableKeys: Array<keyof P06ClaudeSandboxProfile> = [
		"mechanism",
		"wholeProcessIsolation",
		"coversClaudeProcess",
		"coversMcpServers",
		"coversHooks",
		"coversDescendants",
		"deniesOraclePath",
		"deniesForeignCredentials",
		"deniesOtherArmWorkspace",
		"deniesOtherArmEngram",
		"deniesHostHomeSecrets",
		"writeRootsLimitedToRunWorkspaceConfigAndTmp",
		"networkDefaultDeny",
		"networkAllowlistConfigured",
		"nonGenerativeNegativeProbeExecuted",
		"nonGenerativeNegativeProbePassed",
	];
	for (const key of comparableKeys) {
		if (a[key] !== b[key]) reasons.push(`profile_mismatch:${String(key)}`);
	}
	return { equivalent: reasons.length === 0 && evalA.eligible && evalB.eligible, eligible: evalA.eligible && evalB.eligible, reasons };
}
