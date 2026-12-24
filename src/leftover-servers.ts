import { execFile, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createNativeOsAdapter } from "./ecosystem/adapters/index.js";
import type { LiveProcessInfo } from "./ecosystem/types.js";
import { sharedServiceName } from "./poda/terminal/process-kill.js";
import { windowsPowerShell } from "./process-start.js";

/** `x lsp`, `x --stdio` or a program called like `lua-language-server`: each talks only to whoever opened it. */
const LANGUAGE_SERVER_RE = /(?:^|[\s"])(?:(?:--)?lsp|--stdio|(?:[^\s"]*[\\/])?[\w.-]*(?:language-server|langserver)(?:\.\w+)?)(?=$|[\s"])/i;
/** A healthy server closes by itself when its owner ends. */
const GRACE_MS = 2_000;

/**
 * Language servers whose owner is gone, with the programs they opened. The run's
 * own CLI is not always the owner: some servers start through a small launcher,
 * which is all the CLI closes. This only finds candidates: it does not say whose they are.
 */
export function ownerlessServers(processes: LiveProcessInfo[]): LiveProcessInfo[] {
	const startOf = new Map(processes.map((p) => [p.pid, Date.parse(p.startTime)]));
	// An "owner" younger than its child only got the number of the one that ended.
	const ownedBy = (child: LiveProcessInfo): number | undefined => {
		const owner = startOf.get(child.ppid);
		return owner !== undefined && owner <= Date.parse(child.startTime) ? child.ppid : undefined;
	};
	const found = processes.filter((p) => LANGUAGE_SERVER_RE.test(p.commandLine) && ownedBy(p) === undefined);
	const pids = new Set(found.map((p) => p.pid));
	for (const parent of found) {
		for (const p of processes) {
			// A service shared by the machine is nobody's leftover, nor is what hangs from it, though it was born with the mark of the run.
			if (pids.has(p.pid) || ownedBy(p) !== parent.pid || sharedServiceName(p.commandLine)) continue;
			pids.add(p.pid);
			found.push(p);
		}
	}
	return found;
}

/**
 * Closes a process only if it was born with this run's IDU_RUN_ID. Windows has no
 * command that shows another process's variables, so it reads them from its memory.
 * One handle does both steps, so a reused process number cannot slip in between.
 */
const CLOSE_OWN_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition '
using System; using System.Text; using System.Runtime.InteropServices;
public static class IduOwn {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr at, byte[] into, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int kind, IntPtr[] into, int size, out int used);
  static byte[] Read(IntPtr h, long at, long size) {
    byte[] b = new byte[size]; IntPtr got;
    return ReadProcessMemory(h, new IntPtr(at), b, new IntPtr(size), out got) ? b : null;
  }
  public static bool Close(int pid, string mark) {
    IntPtr h = OpenProcess(0x0411, false, pid);
    if (h == IntPtr.Zero) return false;
    try {
      IntPtr[] info = new IntPtr[6]; int used;
      if (NtQueryInformationProcess(h, 0, info, IntPtr.Size * 6, out used) != 0) return false;
      byte[] p = Read(h, info[1].ToInt64() + 0x20, 8); if (p == null) return false;
      long start = BitConverter.ToInt64(p, 0);
      byte[] at = Read(h, start + 0x80, 8), size = Read(h, start + 0x3F0, 8); if (at == null || size == null) return false;
      long length = BitConverter.ToInt64(size, 0); if (length <= 0 || length > 4194304) return false;
      byte[] env = Read(h, BitConverter.ToInt64(at, 0), length); if (env == null) return false;
      string all = (char)0 + Encoding.Unicode.GetString(env);
      return all.IndexOf((char)0 + mark + (char)0, StringComparison.Ordinal) >= 0 && TerminateProcess(h, 1);
    } finally { CloseHandle(h); }
  }
}'
foreach ($id in $env:IDU_CLOSE_PIDS.Split(',')) { if ([IduOwn]::Close([int]$id, 'IDU_RUN_ID=' + $env:IDU_CLOSE_RUN)) { $id } }
`;

/**
 * Whether anything that may be a language server began since then. Most runs open none, and this asks only for that instead of listing
 * every process with its windows, users and ports. The words are those of `LANGUAGE_SERVER_RE`, taken wider. Yes when it cannot be known.
 */
export function maybeServersSince(sinceMs: number): Promise<boolean> {
	const words = ["lsp", "--stdio", "language-server", "langserver"].map((word) => `CommandLine LIKE '%${word}%'`).join(" OR ");
	const script = `$ErrorActionPreference='Stop'; $n=0; $since=(New-Object DateTime 1970,1,1,0,0,0,([DateTimeKind]::Utc)).AddMilliseconds(${Math.trunc(sinceMs)}).ToLocalTime().ToString('yyyyMMddHHmmss.ffffff'); foreach ($p in (New-Object Management.ManagementObjectSearcher "SELECT ProcessId,CreationDate FROM Win32_Process WHERE ${words}").Get()) { if ($p.ProcessId -ne $PID -and [string]::CompareOrdinal([string]$p.CreationDate,$since) -ge 0) { $n++ } }; "found:$n"`;
	return new Promise((done) => {
		try {
			execFile(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 15_000, windowsHide: true }, (err, out) => done(Boolean(err) || out.trim() !== "found:0"));
		} catch {
			done(true);
		}
	});
}

/**
 * Closes the language servers that a finished run left behind and returns their
 * names. Anything else the run left open stays. Windows only: elsewhere a process
 * whose owner ended is given a new one, so it does not show.
 */
export async function closeLeftoverServers(runId: string, startedAtMs = 0): Promise<string[]> {
	if (process.platform !== "win32") return [];
	await delay(GRACE_MS);
	if (!(await maybeServersSince(startedAtMs))) return [];
	const candidates = ownerlessServers((await createNativeOsAdapter().listProcesses?.()) ?? []);
	if (candidates.length === 0) return [];
	const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "-"], {
		input: `& {${CLOSE_OWN_SCRIPT}}\n\n`,
		env: { ...process.env, IDU_CLOSE_RUN: runId, IDU_CLOSE_PIDS: candidates.map((p) => p.pid).join(",") },
		encoding: "utf8",
		stdio: ["pipe", "pipe", "ignore"],
		timeout: 30_000,
		windowsHide: true,
	});
	const closed = new Set(out.split(/\s+/).filter(Boolean).map(Number));
	return candidates.filter((p) => closed.has(p.pid)).map((p) => p.name);
}
