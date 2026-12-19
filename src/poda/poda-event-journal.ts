/**
 * PODA v0.1 — minimal append-only operational event journal.
 *
 * Events are persisted as sanitized JSONL: no capability tokens, provider
 * credentials, prompts or tool payloads. The journal is written by the
 * controller-side runtime only; executors and workers never mount it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const SECRET_KEY =
	/^(token|access[_-]?token|refresh[_-]?token|capability[_-]?token|authorization|credential|credentials|password|api[_-]?key|secret|private[_-]?key|bearer|raw[_-]?prompt|prompt[_-]?text|raw[_-]?body)$/i;
const SECRET_VALUE = /^(sk-|sk_|ghp_|github_pat_|xox[baprs]-|Bearer\s+)/i;
const MAX_STRING = 2_000;

function sanitizeString(value: string): string {
	const trimmed = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…[truncated]` : value;
	if (SECRET_VALUE.test(trimmed.trim())) return "[REDACTED]";
	return trimmed
		.replace(/[A-Za-z]:\\Users\\[^\\\s]+\\[^\s"']*/g, "<host-home-path>")
		.replace(/\/home\/[^\s"']*/g, "<host-home-path>");
}

function sanitize(value: unknown, depth = 0): unknown {
	if (depth > 6) return "[depth-limit]";
	if (value === null || value === undefined) return value;
	if (typeof value === "string") return sanitizeString(value);
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (Array.isArray(value)) return value.slice(0, 200).map((v) => sanitize(v, depth + 1));
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
			if (SECRET_KEY.test(key)) {
				out[key] = "[REDACTED]";
				continue;
			}
			out[key] = sanitize(raw, depth + 1);
		}
		return out;
	}
	return String(value);
}

export interface PodaJournalEvent {
	readonly schemaVersion: 1;
	readonly at: string;
	readonly missionId: string;
	readonly type: string;
	readonly data: Record<string, unknown>;
}

export class PodaEventJournal {
	public constructor(
		private readonly filePath: string,
		private readonly missionId: string,
		private readonly nowFn: () => string = () => new Date().toISOString(),
	) {
		mkdirSync(dirname(filePath), { recursive: true });
	}

	public append(type: string, data: Record<string, unknown> = {}): PodaJournalEvent {
		const event: PodaJournalEvent = {
			schemaVersion: 1,
			at: this.nowFn(),
			missionId: this.missionId,
			type,
			data: sanitize(data) as Record<string, unknown>,
		};
		appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
		return event;
	}

	public read(): PodaJournalEvent[] {
		if (!existsSync(this.filePath)) return [];
		const text = readFileSync(this.filePath, "utf8");
		const events: PodaJournalEvent[] = [];
		for (const line of text.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = JSON.parse(trimmed) as PodaJournalEvent;
				if (parsed && parsed.schemaVersion === 1 && typeof parsed.type === "string") {
					events.push(parsed);
				}
			} catch {
				// Ignore torn/foreign lines; the journal is append-only evidence.
			}
		}
		return events;
	}
}

export function readPodaJournal(filePath: string): PodaJournalEvent[] {
	if (!existsSync(filePath)) return [];
	return new PodaEventJournal(filePath, "read-only").read();
}
