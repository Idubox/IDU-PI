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

/** Runs a program to its end and gives its code; null when it could not start or took too long. Never rejects. */
function codeOf(command: string, args: readonly string[], deadlineMs: number): Promise<number | null> {
	return new Promise((done) => {
		try {
			const killer = spawn(command, [...args], { stdio: "ignore", windowsHide: true });
			const hung = setTimeout(() => {
				killer.kill();
				done(null);
			}, deadlineMs);
			hung.unref();
			killer.once("error", () => done(null));
			killer.once("close", (code) => {
				clearTimeout(hung);
				done(code);
			});
		} catch {
			done(null);
		}
	});
}

/**
 * Resolves true when the process, and the tree under it on Windows, was reached or was already gone. Never rejects. `ours` says whether
 * the number still belongs to the process that was meant: it is asked again before it is used a second time.
 */
export async function killProcessTreeAsync(pid: number | undefined, ours: () => boolean = () => true): Promise<boolean> {
	if (!pid) return true;
	if (process.platform === "win32") {
		const struck = await strikeOnWindows(pid, null);
		if (struck === "ended") return true;
		if (struck === "stranger" || !ours()) return false;
		// That there is no such process (128) is not an answer here: the first try may have ended it and left what it had started.
		return (await codeOf("taskkill", ["/PID", String(pid), "/T", "/F"], TASKKILL_DEADLINE_MS)) === 0;
	}
	for (const target of [-pid, pid]) {
		try {
			process.kill(target, "SIGKILL");
			return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH" && target === pid) return true;
		}
	}
	return false;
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
 * does not give the number to another process in the meantime, so what is ended is what was checked. `began` null: a child of this process
 * that has not ended yet. One created after this was asked is another one, that got its number while the command started.
 *
 * Then what hangs from it, from the top down. `taskkill /T` lists the tree only once, and what one of its processes starts in the meantime
 * stays at work; here the system is asked again until it shows nothing new. A process is of the tree when one of the tree started it: it
 * has its number as parent and is not older, since an older one was started by someone who had that number before.
 */
async function strikeOnWindows(pid: number, began: number | null): Promise<"ended" | "stranger" | "unconfirmed"> {
	const script = `$ErrorActionPreference='Stop'
try { $root=[Diagnostics.Process]::GetProcessById(${pid}) } catch { if ($_.Exception.GetBaseException() -is [ArgumentException]) { exit 3 }; exit 4 }
try { $h=$root.Handle; $t=($root.StartTime.ToUniversalTime()-(New-Object DateTime 1970,1,1,0,0,0,([DateTimeKind]::Utc))).TotalMilliseconds } catch { exit 4 }
if (${began === null ? `$t -gt ${Date.now()}` : `[Math]::Abs($t-(${began})) -gt ${SAME_START_MS}`}) { exit 5 }
if ($root.HasExited) { exit 3 }
$ErrorActionPreference='Continue'
$born=@{ ${pid}=$root.StartTime.ToString('yyyyMMddHHmmss.ffffff') }; $order=New-Object Collections.ArrayList; [void]$order.Add(${pid}); $gone=@{}; $held=@{ ${pid}=$root }
$list=New-Object Management.ManagementObjectSearcher 'SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process'
$until=[DateTime]::UtcNow.AddMilliseconds(${STRIKE_DEADLINE_MS - 2_500})
while ([DateTime]::UtcNow -lt $until) {
  $all=@{}
  try { foreach ($o in $list.Get()) { if ($o.CreationDate) { $all[[int]$o.ProcessId]=@([int]$o.ParentProcessId,[string]$o.CreationDate) } } } catch { exit 6 }
  do {
    $more=$false
    foreach ($id in @($all.Keys)) {
      $by=$all[$id][0]; $at=$all[$id][1]
      if ($id -eq $PID -or $born.ContainsKey($id) -or -not $born.ContainsKey($by) -or [string]::CompareOrdinal($at,$born[$by]) -lt 0) { continue }
      if (-not $held.ContainsKey($by) -and $all.ContainsKey($by) -and $all[$by][1] -ne $born[$by] -and [string]::CompareOrdinal($at,$all[$by][1]) -ge 0) { continue }
      $born[$id]=$at; [void]$order.Add($id); $more=$true
    }
  } while ($more)
  $work=0
  foreach ($id in $order) {
    if ($gone.ContainsKey($id)) { continue }
    $work++
    if (-not $held.ContainsKey($id)) {
      try { $one=[Diagnostics.Process]::GetProcessById($id) } catch { if ($_.Exception.GetBaseException() -is [ArgumentException]) { $gone[$id]=1 }; continue }
      try { $h=$one.Handle; $same=$one.StartTime.ToString('mmss.ff') -eq $born[$id].Substring(10,7) } catch { continue }
      if (-not $same) { $gone[$id]=1; continue }
      $held[$id]=$one
    }
    try { $held[$id].Kill() } catch {}
    try { if ($held[$id].WaitForExit(1000)) { $gone[$id]=1 } } catch {}
  }
  if ($work -eq 0) { exit 0 }
}
exit 6`;
	const code = await codeOf(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], STRIKE_DEADLINE_MS);
	// 3: it was already gone. 5: the number is another process's now, which is left alone.
	return code === 0 || code === 3 ? "ended" : code === 5 ? "stranger" : "unconfirmed";
}

/**
 * Ends the process of a run, but only the very one that was recorded: the same number, created at the same moment. Without that moment
 * nothing is ended. Returns false when it could not be confirmed: a process that could not be asked about, a stranger with its number, or
 * one that nobody can tell from a stranger.
 */
export async function killRecordedProcess(pid: number, began: ProcessStart | null): Promise<boolean> {
	if (!Number.isInteger(pid) || pid <= 0 || !mayExist(pid)) return true;
	if (began === null) return false;
	if (process.platform === "win32") return typeof began === "number" && Number.isFinite(began) && (await strikeOnWindows(pid, began)) === "ended";
	const found = await probeProcess(pid);
	if (found.state !== "running") return found.state === "gone";
	return sameStart(found.startedAt, began) === true && killProcessTreeAsync(pid);
}

/** The stops that have not finished, by child. */
const striking = new WeakMap<object, Promise<boolean>>();

/**
 * Ends a child of this process and what hangs from it. Once it ended nothing is sent: the system may have given its number to another.
 * While it has not, the number is its own; with the moment it began, that is checked again as it is ended. Asked again while it is at it,
 * it gives the same answer: that the child is gone does not say yet that what it started is. Never rejects.
 */
export function killChildTreeAsync(child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode"> | null, began: ProcessStart | null = null): Promise<boolean> {
	if (!child?.pid) return Promise.resolve(true);
	const going = striking.get(child);
	if (going) return going;
	const alive = (): boolean => child.exitCode === null && child.signalCode === null;
	if (!alive()) return Promise.resolve(true);
	const strike = (began === null ? killProcessTreeAsync(child.pid, alive) : killRecordedProcess(child.pid, began)).finally(() => striking.delete(child));
	striking.set(child, strike);
	return strike;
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
