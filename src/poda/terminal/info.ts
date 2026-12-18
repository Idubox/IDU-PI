/**
 * PODA terminal — what idu-pi knows, for quick reading from the conversation.
 * Read only. Nothing here starts an agent.
 */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { readQuotaSnapshots } from "../../quota.js";
import { CrossCliProcessManager } from "../../process-manager.js";

export interface PodaInfoPort {
	status(workingDir: string): Promise<readonly string[]>;
	sessions(): readonly string[];
	/** Reads the cache of 10 minutes: Claude and Antigravity spend one small call when it is empty. */
	quota(): Promise<readonly string[]>;
}

export function podaGitBranch(dir: string): string | null {
	try {
		return execFileSync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
	} catch {
		return null;
	}
}

const ago = (iso: string): string => {
	const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
	return minutes < 60 ? `${minutes} min` : minutes < 2880 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} d`;
};

export function idupiInfoPort(): PodaInfoPort {
	return {
		status: async (workingDir) => {
			const result = await CrossCliProcessManager.getInstance().getCapabilities({ projectPath: workingDir });
			const ok = result.installedClis.filter((cli) => cli.available).length;
			return [
				`Flota activa: ${result.activeFleet} (${result.fleetSource}) · otras: ${(result.availableFleets ?? []).filter((name) => name !== result.activeFleet).join(", ") || "ninguna"}`,
				`CLIs (${ok}/${result.installedClis.length}): ${result.installedClis.map((cli) => `${cli.available ? "●" : "○"} ${cli.name}`).join("  ")}`,
				`Perfiles: ${Object.keys(result.profiles).length}. Regla de un solo orquestador: activa.`,
			];
		},
		sessions: () =>
			CrossCliProcessManager.getInstance()
				.listSessions()
				.slice(0, 12)
				.map((entry) => `${entry.profile.padEnd(10)} ${entry.harness.padEnd(12)} ${String(entry.turnCount).padStart(3)} turnos · hace ${ago(entry.lastActiveAt)} · ${entry.workingDir.replace(homedir(), "~")}`),
		quota: async () => {
			const snapshots = await readQuotaSnapshots({ fresh: false });
			return snapshots.map((snapshot) => {
				const windows = Object.values(snapshot.meters).flatMap((meter) => Object.entries(meter.windows).map(([name, window]) => `${name} ${window.remainingPercent === null || window.remainingPercent === undefined ? "?" : `${Math.round(window.remainingPercent)} %`}`));
				return `${snapshot.harness.padEnd(12)} ${windows.join(" · ") || snapshot.unknownReason || "sin lectura"}${snapshot.stale ? "  (de caché)" : ""}`;
			});
		},
	};
}
