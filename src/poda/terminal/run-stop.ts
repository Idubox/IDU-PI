/**
 * PODA terminal — ending the processes of one run, and knowing whether they ended.
 */
import type { RunRecord } from "../../types.js";
import { parseStart, type ProcessStart } from "../../process-start.js";
import { killRecordedProcess, recordedProcessEnded } from "./process-kill.js";

/** `finished`: it had ended by itself. `unconfirmed`: it may still be working and spending. */
export type PodaStopOutcome = "stopped" | "finished" | "unconfirmed";

/** How long a stop is waited for before it is said that it could not be confirmed. */
export const STOP_CONFIRM_MS = 15_000;
const STOP_PAUSE_MS = 500;

/** Waits for something at most this long; `undefined` when it took longer. The timer holds the process: whoever waits must get its answer. */
export function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), Math.max(0, ms))));
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export type StoppableRecord = Pick<RunRecord, "status" | "pid" | "runnerPid" | "pidStartedAt" | "runnerPidStartedAt">;

/** What the tries to stop one run have seen of it. Kept between them: a record may lose what it said before. */
export interface PodaStopMemory {
	/** Every process it was seen with, and when each began. Null: the record never said, so it is not known which process that is. */
	readonly pids: Map<number, ProcessStart | null>;
	/** It was seen at work after its stop was asked for. */
	working: boolean;
	/** At least one of its processes was ended by a stop: only then is a run that failed one that was stopped. */
	reached: boolean;
}

export const stopMemory = (): PodaStopMemory => ({ pids: new Map(), working: false, reached: false });

const isOver = (record: Pick<RunRecord, "status">): boolean => record.status !== "running" && record.status !== "pending";

function remember(memory: PodaStopMemory, record: StoppableRecord): void {
	for (const [pid, began] of [[record.pid, record.pidStartedAt], [record.runnerPid, record.runnerPidStartedAt]] as const) {
		if (!pid) continue;
		// The first moment that was written is the one that counts.
		memory.pids.set(pid, memory.pids.get(pid) ?? parseStart(began));
	}
}

/**
 * Ends the processes of one run and says what became of it. Stopped means that the record says it ended, that a stop reached it, and that
 * none of the processes it was ever seen with is there. A process that could not be asked about, one that cannot be told from a stranger,
 * a kill that failed or a run without any known process leave it unconfirmed. Never rejects.
 */
export async function endRun(params: {
	readonly read: () => StoppableRecord | null;
	readonly kill?: (pid: number, began: ProcessStart | null) => Promise<boolean>;
	readonly ended?: (pid: number, began: ProcessStart | null) => Promise<boolean>;
	/** The same one in every try to stop this run. */
	readonly memory?: PodaStopMemory;
	readonly confirmMs?: number;
	readonly pauseMs?: number;
}): Promise<PodaStopOutcome> {
	const { read, kill = killRecordedProcess, ended = recordedProcessEnded, memory = stopMemory(), confirmMs = STOP_CONFIRM_MS, pauseMs = STOP_PAUSE_MS } = params;
	const until = Date.now() + confirmMs;
	for (;;) {
		try {
			const record = read();
			if (record) {
				remember(memory, record);
				const pids = [...memory.pids];
				if (!isOver(record)) {
					memory.working = true;
					if ((await Promise.all(pids.map(([pid, began]) => kill(pid, began)))).some(Boolean)) memory.reached = true;
				} else {
					if (!memory.working || record.status === "completed") return "finished";
					// No process known proves nothing.
					if (pids.length > 0 && (await Promise.all(pids.map(([pid, began]) => ended(pid, began)))).every(Boolean)) return memory.reached ? "stopped" : "finished";
				}
			}
		} catch {
			// Not known this time: asked again until the deadline.
		}
		if (Date.now() >= until) return "unconfirmed";
		await new Promise((resume) => setTimeout(resume, pauseMs));
	}
}
