import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorCode } from "./errors.js";
import { KILL_ESCALATION_MS } from "./timeouts.js";

export function isProcessAlive(pid: number): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		if (errorCode(err) === "EPERM") return true;
		if (errorCode(err) === "ESRCH") return false;
		return false;
	}
}

/**
 * Best-effort child RSS sampler for the runner watchdog. Returns the resident
 * set size in bytes, or null when the platform/OS probe fails. Never throws.
 */
export function sampleProcessRssBytes(pid: number): number | null {
	if (!pid || pid <= 0) return null;
	try {
		if (process.platform === "linux") {
			const status = readFileSync(`/proc/${pid}/status`, "utf8");
			const match = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
			if (!match) return null;
			const kb = Number.parseInt(match[1], 10);
			return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
		}
		if (process.platform === "darwin") {
			const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 1500,
			}).trim();
			const kb = Number.parseInt(out, 10);
			return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
		}
		if (process.platform === "win32") {
			const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 1500,
				windowsHide: true,
			});
			const match = out.match(/"([0-9.,]+)\s*K"/i);
			if (!match) return null;
			const kb = Number.parseInt(match[1].replace(/[^0-9]/g, ""), 10);
			return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
		}
	} catch {
		// Sampling is best-effort and must never disrupt a run.
	}
	return null;
}

export function getRunnerScriptPath(): string {
	const jsPath = fileURLToPath(new URL("./runner.js", import.meta.url));
	if (existsSync(jsPath)) return jsPath;
	const distJsPath = resolve(process.cwd(), "dist/src/runner.js");
	if (existsSync(distJsPath)) return distJsPath;
	return jsPath;
}

export function killProcessTree(child: ChildProcess | number, reason = "termination"): void {
	const pid = typeof child === "number" ? child : child.pid;
	if (!pid) return;

	if (process.platform === "win32") {
		// Only the root is ended here: descendants need their birth times checked, which the checked path in process-kill.ts does.
		if (typeof child !== "number") {
			try {
				child.kill("SIGKILL");
			} catch {
				// best effort
			}
			return;
		}
		try {
			execFileSync("taskkill", ["/PID", String(pid), "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
		} catch {
			// best effort
		}
		return;
	}

	// POSIX: process group kill with escalation
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// best effort
		}
	}

	const escalationTimer = setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// best effort
			}
		}
	}, KILL_ESCALATION_MS);
	escalationTimer.unref();
}
