/**
 * PODA terminal — ending a process and its children without blocking the screen.
 *
 * The one in idu-pi runs `taskkill` synchronously and hides its failure. Here the call is asynchronous, has its own deadline, and says
 * whether the process was reached, so that a caller never reports a stop that did not happen.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { askStartTime, SAME_START_MS, sameStart, windowsPowerShell, type ProcessStart } from "../../process-start.js";

const TASKKILL_DEADLINE_MS = 5_000;
/** Checking who a process is, ending it and seeing it gone, all in one command. */
const STRIKE_DEADLINE_MS = 10_000;

/** Resolves true when the process, and the tree under it on Windows, was reached or was already gone. Never rejects. */
export function killProcessTreeAsync(pid: number | undefined): Promise<boolean> {
	if (!pid) return Promise.resolve(true);
	if (process.platform === "win32") {
		return new Promise((done) => {
			let answered = false;
			const answer = (reached: boolean): void => {
				if (answered) return;
				answered = true;
				done(reached);
			};
			try {
				const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
				const hung = setTimeout(() => {
					killer.kill();
					answer(false);
				}, TASKKILL_DEADLINE_MS);
				hung.unref();
				killer.once("error", () => answer(false));
				// 128: there is no such process. It was already gone.
				killer.once("close", (code) => {
					clearTimeout(hung);
					answer(code === 0 || code === 128);
				});
			} catch {
				answer(false);
			}
		});
	}
	for (const target of [-pid, pid]) {
		try {
			process.kill(target, "SIGKILL");
			return Promise.resolve(true);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH" && target === pid) return Promise.resolve(true);
		}
	}
	return Promise.resolve(false);
}

/** What the system says of a pid. `unknown`: it could not be asked, which is never the same as `gone`. */
export type PodaProcessState = { readonly state: "running"; readonly startedAt: ProcessStart } | { readonly state: "gone" } | { readonly state: "unknown" };

/** False only when the system says that there is no such process: an error of any other kind says nothing. */
export function mayExist(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** Whether a process is there and since when. Tests give their own `ask`. Never rejects. */
export async function probeProcess(pid: number, ask: (pid: number) => Promise<ProcessStart | null> = askStartTime): Promise<PodaProcessState> {
	if (!Number.isInteger(pid) || pid <= 0 || !mayExist(pid)) return { state: "gone" };
	const startedAt = await ask(pid).catch(() => null);
	if (startedAt !== null) return { state: "running", startedAt };
	// It may have ended while it was asked about.
	return mayExist(pid) ? { state: "unknown" } : { state: "gone" };
}

/**
 * When a process began, or null when it does not exist; it rejects when that could not be known. A pid alone is not
 * an identity: the system hands it out again. Comparing this with when the run began tells the process of the agent from a stranger
 * that got the same number.
 */
export async function processStartTime(pid: number): Promise<ProcessStart | null> {
	const found = await probeProcess(pid);
	if (found.state === "unknown") throw new Error(`No pude saber si el proceso ${pid} existe.`);
	return found.state === "running" ? found.startedAt : null;
}

/**
 * On Windows one command does it all: it opens the process, compares when it began and ends it while it still holds it open. The system
 * does not give the number to another process in the meantime, so what is ended is what was checked.
 */
function strikeOnWindows(pid: number, began: number): Promise<boolean> {
	const script = `$ErrorActionPreference='Stop'
try { $p=[Diagnostics.Process]::GetProcessById(${pid}) } catch { if ($_.Exception.GetBaseException() -is [ArgumentException]) { exit 3 }; exit 4 }
try { $h=$p.Handle; $t=($p.StartTime.ToUniversalTime()-(New-Object DateTime 1970,1,1,0,0,0,([DateTimeKind]::Utc))).TotalMilliseconds } catch { exit 4 }
if ([Math]::Abs($t-(${began})) -gt ${SAME_START_MS}) { exit 5 }
if ($p.HasExited) { exit 3 }
$ErrorActionPreference='Continue'
$null = & "$env:SystemRoot\\System32\\taskkill.exe" /PID ${pid} /T /F 2>&1
if ($p.WaitForExit(3000)) { exit 0 }
exit 6`;
	return new Promise((done) => {
		try {
			const child = spawn(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true });
			const hung = setTimeout(() => {
				child.kill();
				done(false);
			}, STRIKE_DEADLINE_MS);
			hung.unref();
			child.once("error", () => done(false));
			child.once("close", (code) => {
				clearTimeout(hung);
				// 3: it was already gone. 5: the number is another process's now, which is left alone.
				done(code === 0 || code === 3);
			});
		} catch {
			done(false);
		}
	});
}

/**
 * Ends the process of a run, but only the very one that was recorded: the same number, created at the same moment. Without that moment
 * nothing is ended. Returns false when it could not be confirmed: a process that could not be asked about, a stranger with its number, or
 * one that nobody can tell from a stranger.
 */
export async function killRecordedProcess(pid: number, began: ProcessStart | null): Promise<boolean> {
	if (!Number.isInteger(pid) || pid <= 0 || !mayExist(pid)) return true;
	if (began === null) return false;
	if (process.platform === "win32") return typeof began === "number" && Number.isFinite(began) && strikeOnWindows(pid, began);
	const found = await probeProcess(pid);
	if (found.state !== "running") return found.state === "gone";
	return sameStart(found.startedAt, began) === true && killProcessTreeAsync(pid);
}

/**
 * Ends a child of this process and what hangs from it. Once it ended nothing is sent: the system may have given its number to another.
 * While it has not, the number is its own; with the moment it began, that is checked again as it is ended. Never rejects.
 */
export function killChildTreeAsync(child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode"> | null, began: ProcessStart | null = null): Promise<boolean> {
	if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
	return began === null ? killProcessTreeAsync(child.pid) : killRecordedProcess(child.pid, began);
}

/**
 * Whether the process of a run is no longer there: gone, or its number now belongs to one created at another moment. False when it still
 * runs or it could not be known, as when nobody recorded when it began. Ends nothing.
 */
export async function recordedProcessEnded(pid: number, began: ProcessStart | null, probe: (pid: number) => Promise<PodaProcessState> = probeProcess): Promise<boolean> {
	const found = await probe(pid);
	if (found.state !== "running") return found.state === "gone";
	return began !== null && sameStart(found.startedAt, began) === false;
}

/** Cuts a stream of text into lines, and says when a line is longer than it can be. */
export class PodaLineBuffer {
	private pending = "";
	private overflowed = false;

	public constructor(private readonly maxLine: number) {}

	/** After an overflow nothing more is kept and nothing is parsed: the stream is not what it should be. */
	public push(chunk: string): { readonly lines: string[]; readonly overflow: boolean } {
		if (this.overflowed) return { lines: [], overflow: true };
		this.pending += chunk;
		const lines: string[] = [];
		for (let at = this.pending.indexOf("\n"); at >= 0; at = this.pending.indexOf("\n")) {
			// A completed line is checked too: where the chunks end must not decide what is accepted.
			if (at > this.maxLine) return this.overflow(lines);
			lines.push(this.pending.slice(0, at));
			this.pending = this.pending.slice(at + 1);
		}
		if (this.pending.length > this.maxLine) return this.overflow(lines);
		return { lines, overflow: false };
	}

	private overflow(lines: string[]): { readonly lines: string[]; readonly overflow: boolean } {
		this.overflowed = true;
		this.pending = "";
		return { lines, overflow: true };
	}

	/** What is left when the stream ends without a final newline. Empty after an overflow. */
	public rest(): string {
		return this.pending;
	}
}
