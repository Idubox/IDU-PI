/**
 * PODA terminal — the agents that the user stopped from the screen.
 *
 * The screen and `idu_do` are two processes, and the record of idu-pi only says that the run ended without finishing. So the screen
 * leaves a mark with the id of the run before it ends it, and whoever waits for that run reads it. A mark is in one state, the end of
 * the name of its file: `.asked` while the stop goes on, `.done` once it reached the run, or may have. It is removed when the run turns
 * out to have ended by itself: a failure of its own is never told as a stop.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import type { PodaStopOutcome } from "./run-stop.js";

/** Longer than the screen takes to know what became of a stop. */
const SETTLE_MS = 12_000;
const LOOK_EVERY_MS = 100;
const KEEP_MS = 24 * 60 * 60 * 1000;

const dirOf = (): string => join(getIduHome(), "poda", "stops");
const pathOf = (runId: string, state: "asked" | "done"): string | null => (/^[A-Za-z0-9_-]{1,200}$/.test(runId) ? join(dirOf(), `${runId}.${state}`) : null);

/** The user asked to stop this run. Called before anything is ended. Never throws: without the mark, the stop is still done. */
export function markUserStop(runId: string): void {
	const path = pathOf(runId, "asked");
	if (!path) return;
	try {
		mkdirSync(dirOf(), { recursive: true });
		for (const name of readdirSync(dirOf())) {
			const old = join(dirOf(), name);
			if (/\.(asked|done)$/.test(name) && Date.now() - statSync(old).mtimeMs > KEEP_MS) rmSync(old, { force: true });
		}
	} catch {
		// Old marks are looked at again with the next stop.
	}
	try {
		writeFileSync(path, "", { mode: 0o600 });
	} catch {
		// The run will be told as one that failed.
	}
}

/** What became of the stop. Only one that found the run already ended takes the mark back. Never throws. */
export function settleUserStop(runId: string, outcome: PodaStopOutcome): void {
	const [asked, done] = [pathOf(runId, "asked"), pathOf(runId, "done")];
	if (!asked || !done) return;
	try {
		if (outcome === "finished") rmSync(asked, { force: true });
		else renameSync(asked, done);
	} catch {
		// It stays as asked for.
	}
}

/**
 * Whether the user stopped this run, which ended without finishing. While the screen is still finding out, it waits for it; one that
 * never says counts as stopped, because the user did ask for it. Never rejects.
 */
export async function stoppedByUser(runId: string, waitMs = SETTLE_MS): Promise<boolean> {
	const [asked, done] = [pathOf(runId, "asked"), pathOf(runId, "done")];
	if (!asked || !done) return false;
	const until = Date.now() + waitMs;
	for (;;) {
		if (existsSync(done)) return true;
		// Looked at again: it may have changed its name between the two looks.
		if (!existsSync(asked)) return existsSync(done);
		if (Date.now() >= until) return true;
		await new Promise((resume) => setTimeout(resume, LOOK_EVERY_MS));
	}
}
