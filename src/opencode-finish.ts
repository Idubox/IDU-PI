/**
 * Watches the OpenCode NDJSON stream for a finished answer whose process is
 * still alive. Only an OpenCode stream has a final marker known with certainty:
 * a `step_finish` with reason `stop`, optionally followed by a `background_wait`
 * that lists the job it is waiting for.
 */

/** Silence after a final `step_finish` (reason `stop`) before closing the lingering process. */
export const OPENCODE_FINISH_GRACE_MS = 20_000;

/** Silence after `background_wait`; a background job (tests, builds) may legitimately still be running. */
export const OPENCODE_BACKGROUND_SILENCE_MS = 10 * 60_000;

/** Once the grace time is over, how often the live descendants of the run may be looked at before closing it. */
export const OPENCODE_PROBE_MIN_INTERVAL_MS = 30_000;

export type OpenCodeFinishKind = "stop" | "background_wait";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Incremental parser for the tail of an OpenCode log. It never re-reads old
 * lines; the caller feeds only newly appended bytes. A malformed JSON line
 * disables it for the rest of the run, which leaves the runner's existing
 * timeout behavior untouched.
 */
export class OpenCodeFinishTracker {
	private pending = "";
	private failed = false;
	private marker: "stop" | "background_wait" | "other" | null = null;
	private hasAnswer = false;
	private readonly openTools = new Set<string>();
	private toolSeq = 0;

	public get disabled(): boolean {
		return this.failed;
	}

	public disable(): void {
		this.failed = true;
		this.pending = "";
	}

	public feed(chunk: string): void {
		if (this.failed || !chunk) return;
		this.pending += chunk;
		for (let at = this.pending.indexOf("\n"); at >= 0; at = this.pending.indexOf("\n")) {
			const line = this.pending.slice(0, at);
			this.pending = this.pending.slice(at + 1);
			if (this.failed) return;
			this.consumeLine(line);
		}
	}

	/** The kind of finished answer the last events describe, or null when it is not safe to close. */
	public finishKind(): OpenCodeFinishKind | null {
		// An event cut in half says that it goes on, whatever the last whole one said.
		if (this.failed || !this.hasAnswer || this.openTools.size > 0 || this.pending.trim()) return null;
		if (this.marker === "stop") return "stop";
		if (this.marker === "background_wait") return "background_wait";
		return null;
	}

	private consumeLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			this.disable();
			return;
		}
		if (!isRecord(parsed) || typeof parsed.type !== "string") {
			this.disable();
			return;
		}
		switch (parsed.type) {
			case "step_start":
				this.marker = null;
				return;
			case "text": {
				this.marker = null;
				const part = isRecord(parsed.part) ? parsed.part : null;
				const text = typeof parsed.text === "string" ? parsed.text : typeof part?.text === "string" ? part.text : "";
				if (text.trim()) this.hasAnswer = true;
				return;
			}
			case "tool_use": {
				this.marker = null;
				const part = isRecord(parsed.part) ? parsed.part : null;
				if (!part) return;
				const id =
					typeof part.id === "string"
						? part.id
						: typeof part.partID === "string"
							? part.partID
							: typeof part.callID === "string"
								? part.callID
								: `tool-${++this.toolSeq}`;
				const state = isRecord(part.state) ? part.state : null;
				const status = typeof state?.status === "string" ? state.status.toLowerCase() : "";
				if (status === "completed" || status === "error" || status === "cancelled" || status === "canceled" || status === "failed") {
					this.openTools.delete(id);
				} else {
					this.openTools.add(id);
				}
				return;
			}
			case "step_finish": {
				const part = isRecord(parsed.part) ? parsed.part : null;
				const reason = typeof part?.reason === "string" ? part.reason.toLowerCase() : "";
				this.marker = reason === "stop" ? "stop" : "other";
				return;
			}
			case "background_wait":
				if (this.marker === "stop" || this.marker === "background_wait") this.marker = "background_wait";
				else this.marker = "other";
				return;
			default:
				this.marker = null;
				return;
		}
	}
}
