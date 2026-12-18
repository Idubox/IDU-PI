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
