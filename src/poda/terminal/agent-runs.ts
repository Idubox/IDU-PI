/**
 * PODA terminal — the agents that one turn of the orchestrator started: what each does, and whether something looks wrong.
 *
 * `idu_do` keeps one of these for every agent, waited for or not, so that one can be looked at, collected later or stopped without
 * touching the others. What looks wrong is only said: nothing here ends an agent.
 */
import type { PodaAgentCall, PodaAgentGlance, PodaAgentReply, PodaStopOutcome } from "./agents.js";

/** An agent that wrote nothing for this long is pointed out. A model that thinks may be silent for minutes, so it is only a hint. */
export const IDLE_WARNING_MS = 5 * 60_000;
/** The same action this many times in a row is pointed out as a possible loop. */
export const REPEATED_ACTION_WARNING = 10;
const LAST_ACTIONS = 4;
const MAX_ACTION_CHARS = 120;

/** How long the orchestrator did nothing but wait for an agent, and how much of it for no other at the same time. */
export interface AwaitedTime {
	readonly ms: number;
	/** Of each moment there is at most one agent that it waits for alone: added up over a turn, nothing is counted twice. */
	readonly aloneMs: number;
}

/** Shared by the agents of one turn. An agent that works while the orchestrator does something else blocks nobody. */
export class WaitClock {
	/** Those waited for now, by how many calls. */
	private readonly awaited = new Map<object, number>();
	private readonly spent = new WeakMap<object, { ms: number; aloneMs: number }>();
	private since = 0;

	public constructor(private readonly now: () => number = Date.now) {}

	private settle(): void {
		const at = this.now();
		const passed = Math.max(0, at - this.since);
		this.since = at;
		for (const run of this.awaited.keys()) {
			const before = this.spent.get(run) ?? { ms: 0, aloneMs: 0 };
			this.spent.set(run, { ms: before.ms + passed, aloneMs: before.aloneMs + (this.awaited.size === 1 ? passed : 0) });
		}
	}

	public start(run: object): void {
		this.settle();
		this.awaited.set(run, (this.awaited.get(run) ?? 0) + 1);
	}

	public end(run: object): void {
		this.settle();
		const left = (this.awaited.get(run) ?? 1) - 1;
		if (left > 0) this.awaited.set(run, left);
		else this.awaited.delete(run);
	}

	public of(run: object): AwaitedTime {
		this.settle();
		return this.spent.get(run) ?? { ms: 0, aloneMs: 0 };
	}
}

export interface AgentRun<Result> {
	readonly id: string;
	readonly slot: string;
	/** CLI and model, as they are said. */
	readonly who: string;
	/** Whether the profile that runs can write. */
	readonly writes: boolean;
	readonly startedAt: number;
	/** Null until idu-pi takes it, or when it could not. */
	call: PodaAgentCall | null;
	/** Never rejects. */
	result: Promise<Result>;
	finished: Result | null;
	endedAt: number | null;
	/** The orchestrator already got its answer. */
	collected: boolean;
	/** The complete final answer already reached the orchestrator in this turn. */
	answerGiven: boolean;
	/** It goes on without anyone waiting: it was started so, or a wait ended before it did. */
	kept: boolean;
	/** Calls that wait for it now. */
	waiters: number;
	readonly clock: WaitClock;
	bytes: number;
	lastActivityAt: number;
	/** Why its stop was asked for here. `end`: the turn is over. */
	stopping: "budget" | "stop" | "cancel" | "end" | null;
	outcome: PodaStopOutcome | null;
	/** The user stopped it from the screen. */
	stoppedByUser: boolean;
	/** What is said of it when its stop ends so; `reply` is the answer of one that had finished by itself. */
	explain: ((outcome: PodaStopOutcome, reply?: PodaAgentReply) => Result) | null;
	/** Gives back its place among those at work: later than its end when the stop was not confirmed. */
	free: () => void;
}

export function agentRun<Result>(params: { readonly id: string; readonly slot: string; readonly who: string; readonly writes: boolean; readonly result: Promise<Result>; readonly clock?: WaitClock }): AgentRun<Result> {
	const now = Date.now();
	return { ...params, clock: params.clock ?? new WaitClock(), startedAt: now, call: null, finished: null, endedAt: null, collected: false, answerGiven: false, kept: false, waiters: 0, bytes: 0, lastActivityAt: now, stopping: null, outcome: null, stoppedByUser: false, explain: null, free: () => {} };
}

export function shortDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The tools it called, oldest first, without what it thought between them. */
const actionsOf = (activity: readonly string[]): string[] => activity.filter((line) => line.startsWith("→ ")).map((line) => line.slice(2));

const short = (action: string): string => (action.length > MAX_ACTION_CHARS ? `${action.slice(0, MAX_ACTION_CHARS - 1)}…` : action);

export interface PodaRunSigns {
	/** How long it has written nothing, when that is long. */
	readonly idleMs: number | null;
	/** The action it repeats, when it does so many times in a row. */
	readonly repeated: { readonly action: string; readonly times: number } | null;
}

/** What looks wrong in an agent at work, for whoever says it: the orchestrator is told by `idu_do`, the user by the screen. */
export function runSigns(params: { readonly idleMs: number; readonly activity: readonly string[] }): PodaRunSigns {
	const actions = actionsOf(params.activity);
	const last = actions.at(-1);
	let times = 0;
	while (last !== undefined && times < actions.length && actions[actions.length - 1 - times] === last) times += 1;
	return { idleMs: params.idleMs >= IDLE_WARNING_MS ? params.idleMs : null, repeated: last !== undefined && times >= REPEATED_ACTION_WARNING ? { action: short(last), times } : null };
}

/** The same, as it is said to the orchestrator. Empty when nothing looks wrong. */
export function runWarnings(params: { readonly idleMs: number; readonly activity: readonly string[] }): string[] {
	const { idleMs, repeated } = runSigns(params);
	return [
		...(idleMs !== null ? [`⚠ no activity for ${shortDuration(idleMs)}: it may be stuck, or only thinking`] : []),
		...(repeated ? [`⚠ the same action ${repeated.times} times in a row: ${repeated.action}`] : []),
	];
}

function stateOf(run: AgentRun<unknown>): string {
	if (run.outcome === "unconfirmed") return "stop not confirmed: it may still be working";
	if (run.outcome === "stopped") return run.stoppedByUser ? "stopped by the user" : "stopped";
	if (run.finished !== null) return run.collected ? "finished" : "finished: `wait` gives its answer";
	return run.stopping ? "stopping" : "working";
}

/** One run in a few short lines, never its log. `full` adds its last actions. Never throws. */
export function describeRun(run: AgentRun<unknown>, now: number, full: boolean): string {
	const head = `${run.id} · ${run.who} · ${stateOf(run)} · ${shortDuration((run.endedAt ?? now) - run.startedAt)}`;
	if (run.finished !== null) return run.stoppedByUser ? `${head} · do not send its task again unless the user asks${run.writes ? " · it may have left changes on disk" : ""}${run.collected ? "" : " · `wait` gives what it had written"}` : head;
	let glance: PodaAgentGlance | null = null;
	try {
		glance = run.call?.glance?.() ?? null;
	} catch {
		// Its log cannot be read now: the rest is still said.
	}
	const idleMs = Math.max(0, now - Math.max(run.lastActivityAt, glance?.lastActivityAt ?? 0));
	const activity = glance?.activity ?? [];
	const tokens = glance?.tokens ? ` · ${glance.tokens.input ?? "?"} tokens in, ${glance.tokens.output ?? "?"} out so far` : "";
	const actions = actionsOf(activity).slice(-LAST_ACTIONS).map(short);
	return [
		`${head} · last activity ${shortDuration(idleMs)} ago${tokens}`,
		...(glance?.instead ? [`${glance.instead.slot} (${glance.instead.who}) works in the place of ${run.slot}`] : []),
		...(full ? [actions.length ? `last actions: ${actions.join(" · ")}` : "last actions: none seen yet"] : []),
		...(run.stopping ? [] : runWarnings({ idleMs, activity })),
	].join("\n");
}
