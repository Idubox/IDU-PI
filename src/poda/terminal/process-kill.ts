/**
 * PODA terminal — ending a process and its children without blocking the screen.
 *
 * The one in idu-pi runs `taskkill` synchronously and hides its failure. Here the call is asynchronous, has its own deadline, and says
 * whether the process was reached, so that a caller never reports a stop that did not happen.
 */
import { spawn } from "node:child_process";

const TASKKILL_DEADLINE_MS = 5_000;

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

/**
 * When a process began, in milliseconds, or null when it does not exist. A pid alone is not an identity: the system hands it out again.
 * Comparing this with when the run began tells the process of the agent from a stranger that got the same number.
 */
export function processStartTime(pid: number): Promise<number | null> {
	if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
	return new Promise((done) => {
		const [command, args] = process.platform === "win32"
			? [process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`]]
			: ["ps", ["-o", "etimes=", "-p", String(pid)]];
		try {
			const child = spawn(command as string, args as string[], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
			let out = "";
			const hung = setTimeout(() => {
				child.kill();
				done(null);
			}, 8_000);
			hung.unref();
			child.stdout.on("data", (chunk: Buffer) => void (out += chunk.toString()));
			child.once("error", () => done(null));
			child.once("close", (code) => {
				clearTimeout(hung);
				if (code !== 0) return done(null);
				const value = out.trim();
				const at = process.platform === "win32" ? Date.parse(value) : Date.now() - Number(value) * 1000;
				done(Number.isFinite(at) ? at : null);
			});
		} catch {
			done(null);
		}
	});
}

/**
 * Ends the process of a run, but only if it is the one that the run started: it must have begun when the run did. A record that does
 * not say when, or a process that began at another time, is left alone. Returns false when it could not be confirmed.
 */
export async function killRecordedProcess(pid: number, runStartedAt: string, toleranceMs = 120_000): Promise<boolean> {
	const began = Date.parse(runStartedAt);
	const startedAt = await processStartTime(pid);
	if (startedAt === null) return true;
	if (!Number.isFinite(began) || Math.abs(startedAt - began) > toleranceMs) return false;
	return killProcessTreeAsync(pid);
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
