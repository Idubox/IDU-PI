/**
 * Which agent does a request that names only a role. Not a draw and not the learned choice, which stays in shadow: the same facts always
 * give the same agent. It leaves out those that cannot work now and those that do clearly worse, and takes turns among the rest, so that
 * the first one of the list does not get everything.
 */
import { MIN_RUNS_TO_SAY, MIN_START_FAILURES_TO_SAY, TIE_MARGIN, ranSlotOf, type PodaAgentStanding } from "./learning.js";
import { outcomeOf, type PodaDelegationRecord } from "./delegations.js";

/** One of every so many requests for a role goes to an agent that PODA hardly knows, so that a new one can become known. */
export const NEW_AGENT_EVERY = 4;
/** One that did not start several times in a row is asked again this long after the last one: what kept it from working may be over. */
export const START_AGAIN_MS = 24 * 60 * 60 * 1000;

export interface RoleCandidate {
	readonly slot: string;
	readonly canWrite: boolean;
}

/** A choice made for a role, also before its run is in the record. */
export interface RolePick {
	readonly role: string;
	readonly slot: string;
	readonly at: number;
}

/**
 * The agent for a role, or null when the fleet has none or none of them can work now: one without quota is never given only because there
 * is no other. `agents` in the order of the fleet, which decides between equals.
 */
export function pickForRole<Agent extends RoleCandidate>(params: {
	readonly role: string;
	readonly agents: readonly Agent[];
	readonly standings: ReadonlyMap<string, PodaAgentStanding>;
	readonly history: readonly PodaDelegationRecord[];
	/** Of this turn, oldest first. */
	readonly picks?: readonly RolePick[];
	readonly problems?: ReadonlyMap<string, { readonly blocks: boolean }>;
	readonly busy?: ReadonlyMap<string, number>;
	readonly nowMs?: number;
}): Agent | null {
	const role = params.role.toLowerCase();
	const first = params.agents.find((agent) => agent.slot.toLowerCase().startsWith(`${role}-`));
	if (!first) return null;
	// What the first one may do is what the role may do: a request never gets to write because another agent was free.
	const ofRole = params.agents.filter((agent) => agent.slot.toLowerCase().startsWith(`${role}-`) && agent.canWrite === first.canWrite);
	/** The ones that pass, unless that leaves nobody. */
	const prefer = (from: readonly Agent[], passes: (agent: Agent) => boolean): readonly Agent[] => {
		const left = from.filter(passes);
		return left.length > 0 ? left : from;
	};
	const standing = (agent: Agent): PodaAgentStanding | undefined => params.standings.get(agent.slot);
	let left: readonly Agent[] = ofRole.filter((agent) => params.problems?.get(agent.slot)?.blocks !== true);
	if (left.length === 0) return null;
	// Not starting says nothing of how well it works, only that it could not: after a day it gets another chance.
	const nowMs = params.nowMs ?? Date.now();
	const lastFailedStart = (agent: Agent): number => Math.max(0, ...params.history.filter((record) => record.kind === "run" && ranSlotOf(record) === agent.slot && outcomeOf(record) === "not_started").map((record) => Date.parse(record.at) || 0));
	left = prefer(left, (agent) => (standing(agent)?.notStartedInRow ?? 0) < MIN_START_FAILURES_TO_SAY || nowMs - lastFailedStart(agent) >= START_AGAIN_MS);
	const known = (agent: Agent): boolean => (standing(agent)?.runs ?? 0) >= MIN_RUNS_TO_SAY;
	const best = Math.max(...left.filter(known).map((agent) => standing(agent)!.chance), 0);
	left = prefer(left, (agent) => !known(agent) || best - standing(agent)!.chance < TIE_MARGIN);
	left = prefer(left, (agent) => !params.busy?.get(agent.slot));

	const asked = [
		...params.history.filter((record) => record.kind === "run" && record.asked.toLowerCase() === role).map((record) => record.slot ?? ""),
		...(params.picks ?? []).filter((pick) => pick.role === role).map((pick) => pick.slot),
	];
	if (left.some(known) && left.some((agent) => !known(agent))) {
		const isNew = new Set(ofRole.filter((agent) => !known(agent)).map((agent) => agent.slot));
		const since = asked.length - 1 - asked.map((slot) => isNew.has(slot)).lastIndexOf(true);
		// Only where a poor answer changes nothing: one that writes gets its first runs when it is asked for by name.
		const turnOfNew = !first.canWrite && since >= NEW_AGENT_EVERY - 1;
		left = left.filter((agent) => known(agent) !== turnOfNew);
	}
	const usedAt = new Map<string, number>();
	for (const record of params.history) {
		const slot = record.kind === "run" ? ranSlotOf(record) : null;
		if (slot) usedAt.set(slot, Math.max(usedAt.get(slot) ?? 0, Date.parse(record.at) || 0));
	}
	for (const pick of params.picks ?? []) usedAt.set(pick.slot, Math.max(usedAt.get(pick.slot) ?? 0, pick.at));
	return left.reduce((least, agent) => ((usedAt.get(agent.slot) ?? 0) < (usedAt.get(least.slot) ?? 0) ? agent : least), left[0]!);
}
