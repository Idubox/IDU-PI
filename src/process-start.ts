/**
 * When a process began. A pid alone is not an identity: the system hands it out again. The pid together with the moment the system says
 * that it was created is one, so the runner writes both in the record of a run and whoever ends it later compares them.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const START_TIME_DEADLINE_MS = 8_000;

/**
 * The start of a process, as its system tells it best. Linux: `linux:<boot>:<ticks since that boot>`, which does not move when the clock is
 * set. Elsewhere: a date in milliseconds.
 */
export type ProcessStart = number | string;

const LINUX_START = /^linux:[0-9a-f-]{36}:\d+$/;

/** Two readings of the date of one process differ at most by this: Windows gives it exactly but is rounded here, `ps` always says the same second. */
export const SAME_START_MS = process.platform === "win32" ? 2 : 0;

/** Whether two starts are the same. Null when they cannot be compared, which proves nothing either way. */
export function sameStart(one: ProcessStart, other: ProcessStart): boolean | null {
	if (typeof one === "string" && typeof other === "string") return one === other;
	if (typeof one === "number" && typeof other === "number" && Number.isFinite(one) && Number.isFinite(other)) return Math.abs(one - other) <= SAME_START_MS;
	return null;
}

/** A start as it is kept in the record of a run. */
export const startText = (start: ProcessStart): string => (typeof start === "number" ? new Date(start).toISOString() : start);

/** The start that a record keeps, or null when it says none. */
export function parseStart(text: string | undefined): ProcessStart | null {
	if (text && LINUX_START.test(text)) return text;
	const at = Date.parse(text ?? "");
	return Number.isFinite(at) ? at : null;
}

/** The start of a process of Linux, read from the kernel. Null when it is not there or cannot be read. Tests give their own `read`. */
export function linuxProcessStart(pid: number, read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | null {
	try {
		const stat = read(`/proc/${pid}/stat`);
		// The name of the program is in parentheses and may hold spaces and more of them: after the last one comes field 3. The start is field 22.
		const ticks = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
		const start = `linux:${read("/proc/sys/kernel/random/boot_id").trim()}:${ticks}`;
		return LINUX_START.test(start) ? start : null;
	} catch {
		return null;
	}
}

/** The PowerShell of the system, by its full path. */
export const windowsPowerShell = (): string => (process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "powershell.exe");

/** Asks the system when a process began. Null when it did not say, or when what it says could be of two processes. Never rejects. */
export async function askStartTime(pid: number): Promise<ProcessStart | null> {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (process.platform === "linux") return linuxProcessStart(pid);
	const at = await askDate(pid);
	if (at === null || process.platform === "win32") return at;
	// `ps` only knows the second. Once that second is over, no other process can begin in it: until then this is not an identity.
	const left = at + 1_000 - Date.now();
	if (left <= 0) return at;
	if (left > 1_000) return null;
	await new Promise((resume) => setTimeout(resume, left));
	return askStartTime(pid);
}

function askDate(pid: number): Promise<number | null> {
	return new Promise((done) => {
		const [command, args] = process.platform === "win32"
			? [windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`]]
			: ["ps", ["-o", "lstart=", "-p", String(pid)]];
		try {
			const child = spawn(command as string, args as string[], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, ...(process.platform === "win32" ? {} : { env: { ...process.env, LC_ALL: "C" } }) });
			let out = "";
			const hung = setTimeout(() => {
				child.kill();
				done(null);
			}, START_TIME_DEADLINE_MS);
			hung.unref();
			child.stdout!.on("data", (chunk: Buffer) => void (out += chunk.toString()));
			child.once("error", () => done(null));
			child.once("close", (code) => {
				clearTimeout(hung);
				const at = code === 0 ? Date.parse(out.trim()) : Number.NaN;
				done(Number.isFinite(at) ? at : null);
			});
		} catch {
			done(null);
		}
	});
}
