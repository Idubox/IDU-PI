import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PodaAgentInfo, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { podaHistoryDays, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { agentStandings, reviewedRuns, successRange, verifiedRuns } from "../src/poda/terminal/learning.js";
import { pickForRole } from "../src/poda/terminal/role-pick.js";

const NOW = Date.now();
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
let count = 0;
function run(slot: string, minutesAgo: number, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	count += 1;
	return { v: 1, at: at(minutesAgo), kind: "run", parent: "poda-terminal:t:1", asked: slot, slot, ranSlot: slot, words: [], needHash: `h${count}`, files: 0, labels: [], runId: `IDU-${count}`, harness: "opencode", model: "m", ok: true, outcome: "finished", ...fields };
}
const good = (slot: string, times: number, minutesAgo: number) => Array.from({ length: times }, () => run(slot, minutesAgo));
const agent = (slot: string, canWrite = false) => ({ slot, canWrite });
const pick = (role: string, agents: ReturnType<typeof agent>[], history: PodaDelegationRecord[], more: Partial<Parameters<typeof pickForRole>[0]> = {}) => pickForRole({ role, agents, history, standings: agentStandings(history, NOW), ...more })?.slot;

test("role: the first of the list is not taken when it cannot work or never starts", () => {
	const audits = [agent("audit-2"), agent("audit-1"), agent("audit-3")];
	assert.equal(pick("audit", audits, []), "audit-2", "with nothing known, the order of the fleet");
	assert.equal(pick("audit", audits, [], { problems: new Map([["audit-2", { blocks: true }]]) }), "audit-1");
	assert.equal(pick("audit", audits, [], { problems: new Map([["audit-2", { blocks: false }]]) }), "audit-2", "low quota is not a block");
	const dead = [run("audit-2", 50, { ok: false, outcome: "not_started" }), run("audit-2", 40, { ok: false, outcome: "not_started" })];
	assert.equal(pick("audit", audits, dead), "audit-1");
	const since = [...dead, run("audit-1", 5)];
	assert.equal(pick("audit", audits.slice(0, 2), since), "audit-1");
	assert.equal(pick("audit", audits.slice(0, 2), since, { nowMs: NOW + 25 * 3_600_000 }), "audit-2", "a day later it gets its turn again");
	assert.equal(agentStandings(dead, NOW).get("audit-2")!.runs, 0, "not starting is not a bad result");
	assert.equal(pick("audit", audits, [], { problems: new Map(audits.map(({ slot }) => [slot, { blocks: true }])) }), undefined, "when nobody can, nobody is given");
	assert.equal(pick("music", audits, []), undefined);
});

test("role: agents that do as well take turns, and one that does clearly worse waits until it is the only one", () => {
	const works = [agent("work-1", true), agent("work-2", true), agent("work-3", true)];
	const past = [...good("work-1", 9, 10), ...good("work-3", 9, 30), ...good("work-2", 2, 60), ...Array.from({ length: 7 }, () => run("work-2", 60, { ok: false, outcome: "failed" }))];
	assert.equal(pick("work", works, past), "work-3", "used longer ago; work-2 longer still, and it fails");
	const picks = [{ role: "work", slot: "work-3", at: NOW }];
	assert.equal(pick("work", works, past, { picks }), "work-1", "what was chosen a moment ago counts before it ends");
	assert.equal(pick("work", works, past, { busy: new Map([["work-3", 1]]) }), "work-1");
	assert.equal(pick("work", [works[1]!], past), "work-2");
});

test("role: a new agent that only reads gets one of every four requests, and one that writes none until it is named", () => {
	const agents = [agent("explore-1"), agent("explore-9")];
	const past = good("explore-1", 6, 300);
	const given: string[] = [];
	for (let turn = 0; turn < 9; turn++) {
		const slot = pick("explore", agents, past)!;
		given.push(slot);
		past.push(run(slot, 200 - turn, { asked: "explore" }));
	}
	assert.deepEqual(given.map((slot) => slot.slice(-1)).join(""), "111911191");
	const works = [agent("work-1", true), agent("work-9", true)];
	const asked = Array.from({ length: 12 }, () => run("work-1", 5, { asked: "work" }));
	assert.equal(pick("work", works, asked), "work-1");
	assert.equal(pick("explore", [agent("explore-1"), agent("explore-w", true)], []), "explore-1", "never one that can do more than the role");
});

test("role: idu_do sends requests sent together to different agents, the same one again to the same, and a named slot where it says", async () => {
	const agents: PodaAgentInfo[] = ["explore-1", "explore-2", "explore-3"].map((slot) => ({ slot, harness: "opencode", model: "m", effort: null, role: "Exploración", canWrite: false }));
	const sent: string[] = [];
	const records: PodaDelegationRecord[] = [];
	const past = ["explore-1", "explore-2", "explore-3"].flatMap((slot) => good(slot, 4, 60));
	const options: DelegateToolOptions = {
		port: {
			list: () => agents,
			availability: async () => new Map([["explore-1", { reason: "sin cuota", blocks: true }]]),
			send: ({ slot }) => {
				sent.push(slot);
				return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "hecho", slot, harness: "opencode", model: "m", sessionId: null, durationMs: 5, tokens: null, notes: [], runId: `IDU-x${sent.length}`, outcome: "finished" } satisfies PodaAgentReply) };
			},
		},
		workingDir: "C:/p",
		clean: false,
		parent: "poda-terminal:t:2",
		started: { count: 0 },
		active: new Set(),
		busy: new Map(),
		answered: new Map(),
		ledger: { record: (entry) => void records.push(entry), history: () => [...past, ...records] },
	};
	await Promise.all(["uno", "dos"].map((need) => callDelegateTool({ agent: "explore", need }, options)));
	assert.deepEqual([...sent].sort(), ["explore-2", "explore-3"]);
	const again = await callDelegateTool({ agent: "explore", need: "uno" }, options);
	assert.match(again.content[0]!.text, /Already asked in this turn/);
	assert.equal(sent.length, 2);
	await callDelegateTool({ agent: "explore-3", need: "tres" }, options);
	assert.equal(sent.at(-1), "explore-3");
	assert.deepEqual(records.filter((record) => record.kind === "run").map((record) => record.asked), ["explore", "explore", "explore-3"]);
});

test("role: with all its agents out of quota or paused, none is started and the reasons are said", async () => {
	const agents: PodaAgentInfo[] = ["audit-1", "audit-2"].map((slot) => ({ slot, harness: "opencode", model: "m", effort: null, role: "Auditoría", canWrite: false }));
	const records: PodaDelegationRecord[] = [];
	let sent = 0;
	let problems = new Map([["audit-1", { reason: "le queda 0% de cuota", blocks: true }], ["audit-2", { reason: "en pausa: no contesta", blocks: true }]]);
	const options: DelegateToolOptions = {
		port: {
			list: () => agents,
			availability: async () => problems,
			send: ({ slot }) => {
				sent += 1;
				return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "hecho", slot, harness: "opencode", model: "m", sessionId: null, durationMs: 5, tokens: null, notes: [], runId: `IDU-y${sent}`, outcome: "finished" } satisfies PodaAgentReply) };
			},
		},
		workingDir: "C:/p",
		clean: false,
		parent: "poda-terminal:t:3",
		started: { count: 0 },
		active: new Set(),
		busy: new Map(),
		answered: new Map(),
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	const refused = await callDelegateTool({ agent: "audit", need: "revisa el plan de copias" }, options);
	assert.equal(refused.isError, true);
	assert.match(refused.content[0]!.text, /No audit agent can work now, so none was started[\s\S]*audit-1: le queda 0%[\s\S]*audit-2: en pausa/);
	assert.deepEqual([sent, options.started!.count, records.length], [0, 0, 0]);
	problems = new Map([["audit-2", { reason: "en pausa: no contesta", blocks: true }]]);
	await callDelegateTool({ agent: "audit", need: "revisa el plan de copias" }, options);
	assert.equal(sent, 1, "as soon as one is back it is given");
	assert.equal(records.at(-1)!.slot, "audit-1");
});

test("audits: the work that an auditor was shown whole is what it judged, also of several agents", () => {
	const first = run("work-1", 30, { wrote: true, changed: ["src/a.ts"] });
	const second = run("work-3", 20, { wrote: true, changed: ["src/b.ts", "src/c.ts"] });
	const other = run("work-1", 20, { wrote: true, changed: ["src/a.ts"], parent: "poda-terminal:otra:1" });
	const past = [first, second, other];
	const shown = (files: string[]) => reviewedRuns(past, "poda-terminal:t:3", NOW, files);
	assert.deepEqual(shown(["src/a.ts", "src\\b.ts", "src/c.ts"]), [first.runId, second.runId]);
	assert.deepEqual(shown(["src/a.ts", "src/b.ts"]), [first.runId], "half of the second was not shown");
	assert.deepEqual(shown([]), []);
	const audit = (fields: Partial<PodaDelegationRecord>) => run("audit-1", 5, { reviewed: [first.runId!, second.runId!], ...fields });
	assert.deepEqual([...verifiedRuns([...past, audit({ clean: true, verdict: "clean" })])], [first.runId, second.runId]);
	assert.equal(verifiedRuns([...past, audit({ verdict: "inconclusive" })]).size, 0);
	assert.deepEqual([...verifiedRuns([...past, audit({ clean: true }), audit({ attributed: { [first.runId!]: 1 }, defects: 1 })])], [second.runId], "another audit found something in it");
});

test("learning: few runs say little of how often an agent does well", () => {
	const few = successRange(3, 3);
	const many = successRange(40, 40);
	assert.ok(few.low < 0.6 && many.low > 0.9 && many.high === 1, `${few.low} ${many.low}`);
	assert.deepEqual(successRange(0, 0), { low: 0, high: 1 });
});

test("history: when what is read does not go back far enough, how far it goes is known", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-history-days-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "delegations.jsonl");
	assert.equal(podaHistoryDays(NOW, path, 1000), null, "no record");
	const lines = Array.from({ length: 40 }, (_, index) => `${JSON.stringify(run("work-1", (40 - index) * 1440))}\n`);
	writeFileSync(path, lines.join(""));
	assert.equal(podaHistoryDays(NOW, path, 1_000_000), null, "all of it is read");
	const days = podaHistoryDays(NOW, path, lines[0]!.length * 10 + 5)!;
	assert.ok(days >= 9 && days <= 11, String(days));
});
