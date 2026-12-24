/**
 * PODA terminal — ending a process and its children without blocking the screen.
 *
 * The one in idu-pi runs `taskkill` synchronously and hides its failure. Here the call is asynchronous, has its own deadline, and says
 * whether the process was reached, so that a caller never reports a stop that did not happen.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { askStartTime, SAME_START_MS, sameStart, windowsPowerShell, type ProcessStart } from "../../process-start.js";

/** Checking who a process is, ending it and seeing it gone, all in one command. */
const STRIKE_DEADLINE_MS = 10_000;
/** Ticks of 100 ns: the list of processes of Windows gives the moment of creation cut to the microsecond. */
const SAME_TICKS = 20;
/** The clock of Node on Windows may be some milliseconds behind the one that dates a process: a child just started would look born later. */
const CLOCK_SKEW_MS = 50;

/**
 * Processes shared by the machine or the user, which never belong to one run: even when a run started one, or it hangs below
 * one, it is left alone. Each rule is tested against the process's own command line, read from the system. Add a rule here.
 */
export const SHARED_SERVICE_RULES: readonly { readonly name: string; readonly source: string }[] = [
	{
		name: "opencode-service",
		// Its program is first, with or without quotes: a prompt that mentions the service is not the service.
		source: String.raw`^(?:"(?:[^"]*[\\/])?|[^"\s]*[\\/])?(?:node(?:\.exe)?"?\s+(?:(?:"[^"]*"|\S+)\s+)?(?:"(?:[^"]*[\\/])?|[^"\s]*[\\/])?)?opencode(?:\.[a-z0-9]+)?["\x27]?\s+serve(?:\s|$).*--service(?:\s|$)`,
	},
];
const SHARED_SERVICE_RES = SHARED_SERVICE_RULES.map((rule) => ({ name: rule.name, re: new RegExp(rule.source, "i") }));

export function sharedServiceName(commandLine: string): string | null {
	for (const rule of SHARED_SERVICE_RES) if (rule.re.test(commandLine)) return rule.name;
	return null;
}

/** `x lsp`, `x --stdio` or a program called like `lua-language-server`: each talks only to whoever opened it. */
const LANGUAGE_SERVER_RE = /(?:^|[\s"])(?:(?:--)?lsp|--stdio|(?:[^\s"]*[\\/])?[\w.-]*(?:language-server|langserver)(?:\.\w+)?)(?=$|[\s"])/i;
/** An MCP server, by its own command line: `engram mcp`, `x serve --mcp`, `mcp-server.js`. `build.js --mcp` is work. */
const MCP_SERVER_RE = /\s(?:serve|server|start)\s(?:.*\s)?--mcp(?:\s|$)|(?:^|[\s"'\\/])mcp(?:-server)?(?:\.[cm]?js|\.exe)?(?:\s|$)|modelcontextprotocol/i;

/** The window that Windows gives to every console program, also to a hidden one. */
const CONSOLE_HOST_RE = /^"?(?:[^"]*[\\/])?conhost\.exe"?(?:\s|$)/i;
/** `opencode run`, as its launchers start one another: from the run down it is the agent itself, not a tool of it. */
const OPENCODE_RUN_RE = /^(?:"(?:[^"]*[\\/])?|[^"\s]*[\\/])?(?:node(?:\.exe)?"?\s+(?:"(?:[^"]*[\\/])?|[^"\s]*[\\/])?)?opencode(?:\.[a-z]+)?"?\s+(?:.*\s)?run(?:\s|$)/i;

export type RunProcessKind = "shared" | "server" | "work";

/** What a live process is, from its own command line. `shared` services are never ended; `server` ones are not work at hand. */
export function runProcessKind(commandLine: string, belowLauncher = false): RunProcessKind {
	if (sharedServiceName(commandLine)) return "shared";
	if (CONSOLE_HOST_RE.test(commandLine) || LANGUAGE_SERVER_RE.test(commandLine) || MCP_SERVER_RE.test(commandLine)) return "server";
	return belowLauncher && OPENCODE_RUN_RE.test(commandLine) ? "server" : "work";
}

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
 * Resolves true when the process, and the tree under it on Windows, was reached or was already gone. Never rejects. On Windows the root may
 * have ended and its descendants not: that is false, and it never falls back to a `taskkill /T` that checks nothing.
 */
export async function killProcessTreeAsync(pid: number | undefined): Promise<boolean> {
	if (!pid) return true;
	if (process.platform === "win32") return (await strikeOnWindows(pid, null)) === "ended";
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
 * that has not ended yet. One created after this was asked is another one, that got its number while the command started. With `parent`, so
 * is one that was not started by it.
 *
 * Then what hangs from it, from the top down. `taskkill /T` lists the tree only once, and what one of its processes starts in the meantime
 * stays at work; here the system is asked again until it shows nothing new. A process is of the tree when its parent is of the tree and
 * older, compared by its full creation time; an orphan whose parent number was reused is never followed. Shared services and what hangs
 * from them are never added. The tree is seen and held open before anything of it is ended: when a Node process ends, Windows ends its
 * direct children with it, and what those had started would hang from a number that nobody saw. The root is ended first, and also when the
 * list of processes cannot be read; then the result is unconfirmed.
 * While a process is held open its number is not given again. One that ended before it could be held proves nothing of what says to hang
 * from it later: that is left alone, and the result is unconfirmed too.
 */
async function strikeOnWindows(pid: number, began: number | null, parent: number | null = null): Promise<"ended" | "stranger" | "unconfirmed"> {
	const shared = SHARED_SERVICE_RULES.map((rule) => `'${rule.source.replace(/'/g, "''")}'`).join(",");
	const script = `$ErrorActionPreference='Stop'
$shared=@(${shared})
function Is-Shared([string]$cl) { if (-not $cl) { return $false }; foreach ($r in $shared) { if ($cl -match $r) { return $true } }; return $false }
try { $root=[Diagnostics.Process]::GetProcessById(${pid}) } catch { if ($_.Exception.GetBaseException() -is [ArgumentException]) { exit 3 }; exit 4 }
try { $h=$root.Handle; $t=($root.StartTime.ToUniversalTime()-(New-Object DateTime 1970,1,1,0,0,0,([DateTimeKind]::Utc))).TotalMilliseconds } catch { exit 4 }
if (${began === null ? `$t -gt ${Date.now() + CLOCK_SKEW_MS}` : `[Math]::Abs($t-(${began})) -gt ${SAME_START_MS}`}) { exit 5 }
if ($root.HasExited) { exit 3 }
$rootCl=''; $rootBy=${parent ?? 0}
try { foreach ($o in (New-Object Management.ManagementObjectSearcher "SELECT CommandLine,ParentProcessId FROM Win32_Process WHERE ProcessId=${pid}").Get()) { $rootCl=[string]$o.CommandLine; $rootBy=[int]$o.ParentProcessId } } catch { exit 6 }
if (${parent === null ? "" : `$rootBy -ne ${parent} -or `}(Is-Shared $rootCl)) { exit 5 }
$ErrorActionPreference='Continue'
$born=@{ ${pid}=$root.StartTime.ToUniversalTime().Ticks }; $order=New-Object Collections.ArrayList; [void]$order.Add(${pid}); $gone=@{}; $held=@{ ${pid}=$root }
$list=New-Object Management.ManagementObjectSearcher 'SELECT ProcessId,ParentProcessId,CreationDate,CommandLine,Name FROM Win32_Process'
$until=[DateTime]::UtcNow.AddMilliseconds(${STRIKE_DEADLINE_MS - 2_500}); $lost=@{}; $quiet=0; $looks=0
while ([DateTime]::UtcNow -lt $until) {
  $all=@{}; $unsure=$false; $looks++; $known=$order.Count
  try { foreach ($o in $list.Get()) { if ($o.CreationDate) { $d=[Management.ManagementDateTimeConverter]::ToDateTime([string]$o.CreationDate).ToUniversalTime(); $all[[int]$o.ProcessId]=@([int]$o.ParentProcessId,$d.Ticks,[string]$o.CommandLine,[string]$o.Name) } } } catch { try { $root.Kill() } catch {}; exit 6 }
  do {
    $more=$false
    foreach ($id in @($all.Keys)) {
      if ($id -eq $PID -or $born.ContainsKey($id)) { continue }
      $row=$all[$id]; $by=[int]$row[0]; $at=[long]$row[1]; $cl=[string]$row[2]
      if (-not $born.ContainsKey($by)) { continue }
      $pAt=[long]$born[$by]
      if ($at -lt ($pAt - ${SAME_TICKS})) { continue }
      if ($lost.ContainsKey($by)) { $unsure=$true; continue }
      if ($all.ContainsKey($by) -and [Math]::Abs([long]$all[$by][1] - $pAt) -gt ${SAME_TICKS}) { continue }
      if (-not $cl -and [string]$row[3] -match '^(opencode|node)(\.exe)?$') { $unsure=$true; continue }
      if (Is-Shared $cl) { continue }
      $born[$id]=$at; [void]$order.Add($id); $more=$true
    }
  } while ($more)
  foreach ($id in $order) {
    if ($gone.ContainsKey($id) -or $held.ContainsKey($id)) { continue }
    try { $one=[Diagnostics.Process]::GetProcessById($id) } catch { if ($_.Exception.GetBaseException() -is [ArgumentException]) { $gone[$id]=1; $lost[$id]=1 }; continue }
    try { $h=$one.Handle; $same=[Math]::Abs($one.StartTime.ToUniversalTime().Ticks - [long]$born[$id]) -le ${SAME_TICKS} } catch { continue }
    if (-not $same) { $gone[$id]=1; $lost[$id]=1; continue }
    $held[$id]=$one
  }
  if ($order.Count -gt $known -and $looks -lt 3) { continue }
  $work=0
  foreach ($id in $order) {
    if ($gone.ContainsKey($id)) { continue }
    $work++
    if (-not $held.ContainsKey($id)) { continue }
    try { $held[$id].Kill() } catch {}
    try { if ($held[$id].WaitForExit(1000)) { $gone[$id]=1 } } catch {}
  }
  if ($work -eq 0) { if (-not $unsure) { exit 0 }; $quiet++; if ($quiet -ge 3) { exit 6 }; Start-Sleep -Milliseconds 200 }
}
exit 6`;
	const strike = (): Promise<number | null> => codeOf(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], STRIKE_DEADLINE_MS);
	let code = await strike();
	// A code that is not of the script: PowerShell did not get to run it. Asked again it checks the same process, so nothing else is at risk.
	if (code !== null && ![0, 3, 4, 5, 6].includes(code)) code = await strike();
	// 3: it was already gone. 5: the number is another process's now, or it is a shared service, which is left alone.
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

export interface RunDescendant {
	readonly pid: number;
	readonly ppid: number;
	/** Full creation time, UTC: `yyyyMMddHHmmss.ffffff`. */
	readonly startedAt: string;
	readonly commandLine: string;
	readonly kind: RunProcessKind;
}

export type RunDescendants = { readonly ok: true; readonly descendants: readonly RunDescendant[] } | { readonly ok: false };

export interface ProcessRow {
	readonly pid: number;
	readonly ppid: number;
	/** Full creation time, UTC: `yyyyMMddHHmmss.ffffff`. */
	readonly created: string;
	readonly commandLine: string;
}

export type ProcessRows = { readonly ok: true; readonly rows: readonly ProcessRow[] } | { readonly ok: false };

function execText(command: string, args: readonly string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<string | null> {
	return new Promise((done) => {
		try {
			execFile(command, [...args], { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...(env ? { env } : {}) }, (err, stdout) => done(err ? null : String(stdout)));
		} catch {
			done(null);
		}
	});
}

function fixedUtc(ms: number): string {
	const at = new Date(ms);
	const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
	return `${pad(at.getUTCFullYear(), 4)}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}.${pad(at.getUTCMilliseconds(), 3)}000`;
}

function createdMs(created: string): number {
	const match = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{1,6})$/.exec(created);
	if (!match) return Number.NaN;
	return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7].padEnd(3, "0").slice(0, 3)));
}

/** Every process with its parent, full creation time and command line; `ok: false` when it could not be read. */
export async function readProcessRows(): Promise<ProcessRows> {
	try {
		if (process.platform === "win32") {
			const script = `$ErrorActionPreference='Stop'; $items=@(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; created=if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmss.ffffff',[Globalization.CultureInfo]::InvariantCulture)}else{''}; cmd=[string]$_.CommandLine } }); ConvertTo-Json -InputObject $items -Depth 3 -Compress`;
			const out = await execText(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], 15_000);
			if (out === null) return { ok: false };
			const parsed: unknown = JSON.parse(out.trim() || "[]");
			if (!Array.isArray(parsed)) return { ok: false };
			const rows: ProcessRow[] = [];
			for (const raw of parsed) {
				if (!raw || typeof raw !== "object") return { ok: false };
				const row = raw as Record<string, unknown>;
				if (typeof row.pid !== "number" || typeof row.ppid !== "number" || typeof row.created !== "string") return { ok: false };
				rows.push({ pid: row.pid, ppid: row.ppid, created: row.created, commandLine: typeof row.cmd === "string" ? row.cmd : "" });
			}
			return { ok: true, rows };
		}
		const out = await execText("ps", ["-eo", "pid=,ppid=,lstart=,args="], 8_000, { ...process.env, LC_ALL: "C" });
		if (out === null) return { ok: false };
		const rows: ProcessRow[] = [];
		for (const line of out.split(/\r?\n/)) {
			const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/.exec(line);
			if (!match) continue;
			const at = Date.parse(match[3]!);
			if (!Number.isFinite(at)) continue;
			rows.push({ pid: Number(match[1]), ppid: Number(match[2]), created: fixedUtc(at), commandLine: match[4] ?? "" });
		}
		return { ok: true, rows };
	} catch {
		return { ok: false };
	}
}

/**
 * The live descendants of a run, read once from the system. A process is of the tree only when its parent is of the tree and older,
 * with full creation times; a shared service is reported but never traversed. `ok: false` when the system could not be read.
 */
export async function probeRunDescendants(
	rootPid: number,
	rootStartedAt: ProcessStart | null,
	read: () => Promise<ProcessRows> = readProcessRows,
): Promise<RunDescendants> {
	if (!Number.isInteger(rootPid) || rootPid <= 0) return { ok: true, descendants: [] };
	let snapshot: ProcessRows;
	try {
		snapshot = await read();
	} catch {
		return { ok: false };
	}
	if (!snapshot.ok) return { ok: false };
	const byPid = new Map(snapshot.rows.map((row) => [row.pid, row]));
	const root = byPid.get(rootPid);
	if (!root) return { ok: true, descendants: [] };
	if (typeof rootStartedAt === "number" && Number.isFinite(rootStartedAt)) {
		const at = createdMs(root.created);
		if (!Number.isFinite(at) || Math.abs(at - rootStartedAt) > SAME_START_MS) return { ok: true, descendants: [] };
	}
	const children = new Map<number, ProcessRow[]>();
	for (const row of snapshot.rows) {
		if (row.pid === row.ppid || !row.created) continue;
		const list = children.get(row.ppid) ?? [];
		list.push(row);
		children.set(row.ppid, list);
	}
	const seen = new Set<number>([rootPid]);
	const launchers = new Set<number>([rootPid]);
	const born = new Map<number, string>([[rootPid, root.created]]);
	const queue: number[] = [rootPid];
	const out: RunDescendant[] = [];
	while (queue.length > 0) {
		const parent = queue.shift()!;
		const parentBorn = born.get(parent)!;
		for (const row of children.get(parent) ?? []) {
			if (seen.has(row.pid) || row.pid === process.pid) continue;
			if (row.created < parentBorn) continue;
			seen.add(row.pid);
			const kind = runProcessKind(row.commandLine, launchers.has(parent));
			if (launchers.has(parent) && OPENCODE_RUN_RE.test(row.commandLine)) launchers.add(row.pid);
			out.push({ pid: row.pid, ppid: row.ppid, startedAt: row.created, commandLine: row.commandLine, kind });
			if (kind === "shared") continue;
			born.set(row.pid, row.created);
			queue.push(row.pid);
		}
	}
	return { ok: true, descendants: out };
}

/** The stops that have not finished, by child. */
const striking = new WeakMap<object, Promise<boolean>>();
/** Children that ended without it being known whether what they started did. */
const unconfirmed = new WeakSet<object>();

/**
 * Ends a child of this process and what hangs from it. Once it ended nothing is sent: the system may have given its number to another.
 * While it has not, the number is its own; with the moment it began, that is checked again as it is ended. Asked again while it is at it,
 * it gives the same answer: that the child is gone does not say yet that what it started is. Never rejects.
 */
export function killChildTreeAsync(child: (Pick<ChildProcess, "pid" | "exitCode" | "signalCode"> & { kill?: ChildProcess["kill"] }) | null, began: ProcessStart | null = null): Promise<boolean> {
	if (!child?.pid) return Promise.resolve(true);
	const going = striking.get(child);
	if (going) return going;
	const alive = (): boolean => child.exitCode === null && child.signalCode === null;
	if (!alive()) return Promise.resolve(!unconfirmed.has(child));
	const { pid } = child;
	const strike = (async (): Promise<boolean> => {
		if (process.platform !== "win32") return began === null ? killProcessTreeAsync(pid) : killRecordedProcess(pid, began);
		if (began !== null && typeof began !== "number") return false;
		const struck = await strikeOnWindows(pid, began, process.pid);
		// Nothing could be asked, not even about the child; but that one is ours for certain while it has not ended: Node holds it open.
		if (struck === "unconfirmed" && alive()) child.kill?.("SIGKILL");
		return struck === "ended";
	})().then((ended) => {
		striking.delete(child);
		if (!ended) unconfirmed.add(child);
		return ended;
	});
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
