import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { asksForChanges, auditEvidence, type AuditEvidence } from "../src/poda/terminal/audit-evidence.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { agentStandings, auditVerdict, learningSummary, verifiedRuns } from "../src/poda/terminal/learning.js";

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "audit-1", harness: "codex", model: "m2", effort: null, role: "Auditoría", canWrite: false },
];
const PARENT = "poda-terminal:t:1";
/** What the auditor of the pilot answered when its environment refused `git diff`. */
const BLOCKED_REPLY = "**Auditoría bloqueada.** El entorno rechazó `git diff`: no pude probar los cambios y no pude verificar los tests. No hay evidencia suficiente para emitir un veredicto.";

function repo(t: TestContext, files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "poda-evidence-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
	const write = (path: string, text: string): void => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	};
	const commit = (message: string): string => {
		git("add", "-A", "-f");
		git("commit", "--no-verify", "-q", "-m", message);
		return git("rev-parse", "HEAD");
	};
	git("init", "-q");
	for (const [path, text] of Object.entries(files)) write(path, text);
	commit("base");
	return { dir, git, write, commit };
}

const later = (): string => new Date(Date.now() + 5_000).toISOString();
const record = (fields: Partial<PodaDelegationRecord>): PodaDelegationRecord => ({ v: 1, at: later(), kind: "direct", parent: PARENT, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], ...fields });
const edited = (path: string, more: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord => record({ direct: "edit", ok: true, wrote: true, changed: [path], ...more });
const evidence = (dir: string, more: Partial<Parameters<typeof auditEvidence>[0]> = {}): AuditEvidence => auditEvidence({ workingDir: dir, need: "audita los cambios", files: [], history: [], parent: PARENT, ...more });
function ready(found: AuditEvidence) {
	assert.equal(found.kind, "ready", JSON.stringify(found));
	return found as Extract<AuditEvidence, { kind: "ready" }>;
}
function blocked(found: AuditEvidence): string {
	assert.equal(found.kind, "blocked", JSON.stringify(found));
	return (found as Extract<AuditEvidence, { kind: "blocked" }>).reason;
}

test("audit evidence: only an audit of changes asks for them, and what it must not do is not what it reviews", () => {
	for (const need of ["Audita los cambios sin commitear", "revisa el `git diff`", "Review the uncommitted changes. Do not change anything.", "audita el commit abc1234", "audit this change", "mira lo sin commitear"]) assert.equal(asksForChanges(need), "asked", need);
	for (const need of ["audita la arquitectura", "Audita el módulo de pagos. No hagas cambios.", "review src/diff.ts without making any changes", "revisa la seguridad, sin hacer commits"]) assert.equal(asksForChanges(need), null, need);
	for (const need of ["audita lo último", "audita a work-1", "audita IDU-20261222033439-work-1-x1zf"]) assert.equal(asksForChanges(need), "implied", need);
});

test("audit evidence: the diff and the new files are handed over; ignored, forbidden and secret things are not", (t) => {
	const { dir, write } = repo(t, { "src/a.ts": "const a = 1;\n", "pnpm-lock.yaml": "v: 1\n", ".gitignore": "tmp/\n", "b.bin": "x" });
	const key = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
	write("src/a.ts", `const a = 2;\nconst key = "${key}";\n`);
	write("src/nuevo.ts", "export const nuevo = true;\n");
	write("tmp/ignorado.ts", "no\n");
	write(".env.local", "CLAVE=valor-privado\n");
	write("pnpm-lock.yaml", "v: 2\n");
	const found = ready(evidence(dir));
	assert.match(found.text, /-const a = 1;\n\+const a = 2;/);
	assert.match(found.text, /new file src\/nuevo\.ts\n\+export const nuevo = true;/);
	assert.doesNotMatch(found.text, /ignorado|valor-privado|v: 2/);
	assert.ok(!found.text.includes(key), "the secret is taken out");
	assert.match(found.text, /Not shown: .*pnpm-lock\.yaml \(lockfiles\)/);
	assert.match(found.text, /\.env\.local \(\.env files\)/);
	assert.equal(found.coverage, "partial", "something that changed was not shown");
	assert.match(found.text, /Who made each change is not known/);
});

test("audit evidence: the changes of this task are told apart from those that were there before it", (t) => {
	const { dir, write, commit } = repo(t, { "tarea.ts": "1\n", "previo.ts": "1\n", "mixto.ts": "1\n" });
	for (const path of ["tarea.ts", "previo.ts", "mixto.ts"]) write(path, `cambio de ${path}\n`);
	write("del-agente.ts", "nuevo\n");
	const history = [
		edited("tarea.ts"),
		edited("mixto.ts", { dirty: ["mixto.ts"] }),
		// Later edits find the file dirty because of this same task: the first record is the one that counts.
		edited("tarea.ts", { dirty: ["tarea.ts"] }),
		record({ kind: "run", slot: "work-1", runId: "IDU-1", wrote: true, changed: ["del-agente.ts"] }),
		edited("previo.ts", { parent: "poda-terminal:otra:4" }),
	];
	const found = ready(evidence(dir, { history }));
	assert.match(found.text, /\+cambio de tarea\.ts/);
	assert.match(found.text, /new file del-agente\.ts/);
	assert.match(found.text, /already had uncommitted changes before this task.*: mixto\.ts\n/);
	assert.match(found.text, /not part of this review: previo\.ts\n/);
	assert.doesNotMatch(found.text, /cambio de previo/);
	assert.match(found.note, /3 changed files.*earlier changes mixed in: mixto\.ts; left out.*previo\.ts/);
	assert.equal(found.coverage, "full");
	// Named in `files`, that one is what is reviewed.
	const named = ready(evidence(dir, { history, files: [join(dir, "previo.ts")] }));
	assert.match(named.text, /\+cambio de previo/);
	assert.match(named.text, /This task did not change these.*previo\.ts/);
	assert.doesNotMatch(named.text, /\+cambio de tarea/);
	// Once committed, an old record says nothing of what changes later.
	commit("todo");
	write("tarea.ts", "del usuario\n");
	const old = history.map((entry) => ({ ...entry, at: new Date(Date.now() - 60_000).toISOString() }));
	assert.match(ready(evidence(dir, { history: old })).text, /Who made each change is not known/);
});

test("audit evidence: a commit or a range named in the request is what is reviewed", (t) => {
	const { dir, write, commit } = repo(t, { "a.ts": "uno\n" });
	write("a.ts", "dos\n");
	const second = commit("dos");
	write("a.ts", "tres\n");
	const third = commit("tres");
	write("a.ts", "sin commit\n");
	const one = ready(evidence(dir, { need: `audita el commit ${second.slice(0, 8)}` }));
	assert.match(one.text, /-uno\n\+dos/);
	assert.doesNotMatch(one.text, /tres|sin commit\n/);
	assert.match(ready(evidence(dir, { need: `revisa los cambios de ${second}..${third}` })).text, /-dos\n\+tres/);
	assert.match(ready(evidence(dir, { need: "audita el último commit" })).text, /-dos\n\+tres/);
	assert.match(ready(evidence(dir, { need: "audita los cambios desde el último commit" })).text, /-tres\n\+sin commit/);
	assert.match(blocked(evidence(dir, { need: "audita el commit abcdef1234" })), /commit abcdef1234 is not in this repository/);
	assert.match(blocked(evidence(dir, { need: `audita los cambios HEAD..rama-que-no-esta` })), /range .* is not in this repository/);
});

test("audit evidence: what does not fit is said before anything is spent, with groups that do fit", (t) => {
	const long = (word: string): string => Array.from({ length: 60 }, (_, n) => `${word} linea ${n}`).join("\n");
	const { dir, write } = repo(t, { "a.ts": "a\n", "b.ts": "b\n" });
	write("a.ts", long("aaaa"));
	write("b.ts", long("bbbb"));
	assert.match(blocked(evidence(dir, { room: 3_000 })), /Send one audit for each group.*\[a\.ts\] \[b\.ts\]/);
	assert.equal(ready(evidence(dir, { room: 3_000, files: [join(dir, "a.ts")] })).coverage, "full");
	// A new file that does not fit is read by the auditor: all of it is the change, so nothing is lost.
	write("nuevo.ts", long("cccc"));
	const found = ready(evidence(dir, { room: 4_200 }));
	assert.match(found.text, /Read them whole: nuevo\.ts/);
	assert.equal(found.coverage, "full");
	// A request that takes all the room itself still sends the auditor to the new files.
	const only = repo(t, { "a.ts": "a\n" });
	only.write("nuevo.ts", "b\n");
	assert.match(ready(evidence(only.dir, { room: 1_000 })).text, /Read them whole: nuevo\.ts/);
});

test("audit evidence: with nothing to review it is blocked; with files it goes, and never proves anything", (t) => {
	const { dir } = repo(t, { "a.ts": "a\n" });
	assert.match(blocked(evidence(dir)), /no uncommitted changes.*commit or range/);
	assert.equal(ready(evidence(dir, { files: [join(dir, "a.ts")] })).coverage, "none");
	assert.equal(evidence(dir, { need: "audita lo último" }).kind, "none", "not asked for in so many words: as before");
	const plain = mkdtempSync(join(tmpdir(), "poda-evidence-plain-"));
	t.after(() => rmSync(plain, { recursive: true, force: true }));
	assert.match(blocked(evidence(plain)), /not a git repository/);
});

function setup(dir: string, reply: () => Partial<PodaAgentReply>) {
	const records: PodaDelegationRecord[] = [];
	const sent: { slot: string; text: string }[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot, text }): PodaAgentCall => {
			sent.push({ slot, text });
			return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "ok", slot, harness: "codex", model: "m", sessionId: null, durationMs: 1000, tokens: { input: 10, output: 1 }, notes: [], runId: `IDU-20261223000000-${slot}-${sent.length}`, ...reply() }) };
		},
	};
	const options: DelegateToolOptions = { port, workingDir: dir, clean: false, manos: true, parent: PARENT, started: { count: 0 }, active: new Set(), busy: new Map(), answered: new Map(), ledger: { record: (entry) => void records.push(entry), history: () => records } };
	const call = async (args: object) => {
		const result = await callDelegateTool(args, options);
		return { text: result.content[0]!.text, isError: result.isError === true };
	};
	return { records, sent, options, call };
}

test("audit: PODA starts nobody when it has no changes to give, and records it as blocked", async (t) => {
	const { dir } = repo(t, { "a.ts": "a\n" });
	const f = setup(dir, () => ({}));
	const said = await f.call({ need: "audita el diff", agent: "audit-1" });
	assert.equal(said.isError, true);
	assert.match(said.text, /^Audit not started, and nothing was spent: there are no uncommitted changes/);
	assert.equal(f.sent.length, 0);
	assert.equal(f.options.started!.count, 0, "it does not take a place of the turn");
	assert.deepEqual(f.records.map((entry) => [entry.kind, entry.verdict, entry.clean]), [["held", "blocked", undefined]]);
	assert.match(learningSummary(f.records, Date.now() + 1000), /1 auditorías no prueban nada: 0 bloqueadas.* y 1 que no se lanzaron/);
});

test("audit: a blocked, inconclusive or partial audit never verifies the work, and a clean one does", async (t) => {
	const { dir, write } = repo(t, { "a.ts": "a\n", "pnpm-lock.yaml": "1\n" });
	let answer = "hecho";
	const f = setup(dir, () => ({ text: answer }));
	await f.call({ need: "haz el botón", agent: "work-1" });
	write("a.ts", "b\n");
	const work = f.records[0]!.runId!;
	const audit = async (reply: string) => {
		answer = reply;
		const said = await f.call({ need: `audita los cambios de ${work}`, agent: "audit-1" });
		return { said: said.text, entry: f.records.at(-1)! };
	};
	const stopped = await audit(BLOCKED_REPLY);
	assert.match(f.sent.at(-1)!.text, /-a\n\+b/, "it had the diff in its request");
	assert.deepEqual([stopped.entry.verdict, stopped.entry.outcome, stopped.entry.audited, stopped.entry.clean], ["blocked", "incomplete", undefined, undefined]);
	assert.match(stopped.said, /PODA: this audit could not review the changes: recorded as blocked/);
	assert.equal(agentStandings(f.records, Date.now() + 1000).get("audit-1")!.good, 0);
	write("a.ts", "c\n");
	const vague = await audit("Lo he mirado por encima.");
	assert.deepEqual([vague.entry.verdict, vague.entry.clean], ["inconclusive", undefined]);
	assert.match(vague.said, /inconclusive/);
	write("pnpm-lock.yaml", "2\n");
	const part = await audit("No problems found.");
	assert.deepEqual([part.entry.verdict, part.entry.clean], ["partial", undefined]);
	assert.equal(verifiedRuns(f.records).size, 0);
	write("pnpm-lock.yaml", "1\n");
	write("a.ts", "d\n");
	const clean = await audit("No problems found.");
	assert.deepEqual([clean.entry.verdict, clean.entry.clean], ["clean", true]);
	assert.deepEqual([...verifiedRuns(f.records)], [work]);
});

test("audit: the same request is asked again once the changes are other, and not when they are the same", async (t) => {
	const { dir, write } = repo(t, { "a.ts": "a\n" });
	const f = setup(dir, () => ({ text: "No problems found." }));
	write("a.ts", "b\n");
	await f.call({ need: "audita los cambios", agent: "audit-1" });
	assert.match((await f.call({ need: "audita los cambios", agent: "audit-1" })).text, /^Already asked in this turn/);
	write("a.ts", "c\n");
	await f.call({ need: "audita los cambios", agent: "audit-1" });
	assert.equal(f.sent.length, 2);
});

test("audit: a direct edit records whether the file already had changes of before", async (t) => {
	const { dir, write } = repo(t, { "limpio.ts": "a\n", "tocado.ts": "a\n" });
	write("tocado.ts", "a\ndel usuario\n");
	const f = setup(dir, () => ({ text: "No problems found." }));
	for (const file of ["limpio.ts", "tocado.ts", "limpio.ts"]) await f.call({ action: "edit", edit: { file, old: "a\n", new: "a\nb\n" } });
	assert.deepEqual(f.records.map((entry) => entry.dirty), [undefined, ["tocado.ts"], undefined]);
});

test("audit verdict: a review that speaks of blocked audits is not a blocked one", () => {
	assert.equal(auditVerdict(BLOCKED_REPLY, true, "full"), "blocked");
	assert.equal(auditVerdict("Audit blocked: the files cannot be opened.", true, null), "blocked");
	assert.equal(auditVerdict("El código registra la auditoría bloqueada como incompleta.\nNo problems found.", true, "full"), "clean");
	assert.equal(auditVerdict("- High: la clave queda en el registro", true, "full"), "defects");
	assert.equal(auditVerdict("No problems found.", false, "full"), "inconclusive");
	assert.equal(auditVerdict("No problems found.", true, "none"), "inconclusive");
	assert.equal(auditVerdict("Todo bien", true, null), null, "an audit of something else is told as before");
});
