import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { callDelegateTool, PODA_DO_TOOL, runDelegateServer } from "../src/poda/terminal/delegate-server.js";
import { writeIduDoMcpConfig } from "../src/poda/terminal/orchestrator.js";
import { approveTest, approvedTestNames, isManosSaved, isScriptApproved, MANOS_ENV, readPackageScripts, setManosSaved } from "../src/poda/terminal/manos.js";
import { PodaConversation, type PodaConversationHost } from "../src/poda/terminal/conversation.js";
import type { PodaConversationDeps } from "../src/poda/terminal/conversation.js";
import { toolLine } from "../src/poda/terminal/activity.js";
import { attributeDefects } from "../src/poda/terminal/learning.js";
import type { PodaAgentInfo, PodaAgentPort, PodaAgentReply, PodaAgentCall } from "../src/poda/terminal/agents.js";
import type { PodaOrchestratorCall, PodaOrchestratorPort } from "../src/poda/terminal/orchestrator.js";
import type { PodaDelegationLedger, PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import type { PodaChatState, PodaPicker } from "../src/poda/terminal/render.js";
import { PassThrough } from "node:stream";

const folder = (t: TestContext): string => {
	const path = mkdtempSync(join(tmpdir(), "poda-manos-"));
	t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return path;
};
const withHome = (t: TestContext): string => {
	const home = folder(t);
	const previous = { home: process.env.IDU_HOME, manos: process.env[MANOS_ENV] };
	process.env.IDU_HOME = home;
	delete process.env[MANOS_ENV];
	t.after(() => {
		if (previous.home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous.home;
		if (previous.manos === undefined) delete process.env[MANOS_ENV];
		else process.env[MANOS_ENV] = previous.manos;
	});
	return home;
};
const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "deepseek", effort: "max", role: "Trabajo", canWrite: true },
];
const port = (): PodaAgentPort => ({
	list: () => AGENTS,
	send: (params) => {
		const call: PodaAgentCall = { cancel: () => {}, done: new Promise<PodaAgentReply>(() => {}) };
		void params;
		return call;
	},
});
const ledgerOf = (records: PodaDelegationRecord[]): PodaDelegationLedger => ({ record: (entry) => void records.push(entry), history: () => records });
const base = (dir: string, extra: Record<string, unknown> = {}) => ({ port: port(), workingDir: dir, clean: true, manos: true, parent: "poda-terminal:t:1", ...extra });
const resultText = (result: Awaited<ReturnType<typeof callDelegateTool>>): string => result.content[0]!.text;
const edit = (file: string, old: string, replacement: string) => ({ action: "edit", edit: { file, old, new: replacement } });

test("manos: off by default, and without permission each direct action answers with /manos in one sentence", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "a.txt"), "x\n");
	// A project file cannot turn it on.
	writeFileSync(join(dir, "manos.json"), JSON.stringify({ version: 1, folders: { [dir]: true } }));
	const options = base(dir, { manos: false });
	const before = await callDelegateTool(edit("a.txt", "x", "y"), options);
	assert.equal(before.isError, true);
	assert.match(resultText(before), /\/manos/);
	assert.equal(resultText(before).split(/\n/).length, 1);
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "x\n");
	assert.equal((await callDelegateTool({ action: "undo" }, options)).isError, true);
	assert.equal((await callDelegateTool({ action: "test", run: "x" }, options)).isError, true);
	// Without permission the listing does not carry the short hint; with it, it does.
	process.env[MANOS_ENV] = "0";
	const listedOff = resultText(await callDelegateTool({}, options));
	assert.doesNotMatch(listedOff, /small change: do it yourself/);
	const listedOn = resultText(await callDelegateTool({}, base(dir)));
	assert.match(listedOn, /^small change: do it yourself with edit\/test; long: work-\*$/m);
	assert.equal(isManosSaved(dir, home), false);
	setManosSaved(dir, true, home);
	assert.equal(isManosSaved(dir, home), true);
	assert.equal(existsSync(join(home, "poda", "manos.json")), true);
});

test("manos: edit creates and replaces exact text once, preserving CRLF and BOM, and rejects repeated text", async (t) => {
	withHome(t);
	const dir = folder(t);
	const options = base(dir);
	const created = await callDelegateTool(edit("nuevo.txt", "", "uno\ndos\n"), options);
	assert.equal(created.isError, undefined);
	assert.equal(readFileSync(join(dir, "nuevo.txt"), "utf8"), "uno\ndos\n");
	assert.match(resultText(created), /\+uno/);
	assert.match(resultText(created), /edited nuevo\.txt/);
	const exists = await callDelegateTool(edit("nuevo.txt", "", "otra"), options);
	assert.equal(exists.isError, true);

	const crlf = Buffer.from("\uFEFFuno\r\ndos\r\ntres\r\n", "utf8");
	writeFileSync(join(dir, "crlf.txt"), crlf);
	const repeated = await callDelegateTool(edit("crlf.txt", "o", "O"), options);
	assert.equal(repeated.isError, true);
	assert.match(resultText(repeated), /more than once/);
	const notFound = await callDelegateTool(edit("crlf.txt", "cuatro", "x"), options);
	assert.equal(notFound.isError, true);
	const edited = await callDelegateTool(edit("crlf.txt", "uno\ndos", "uno\nDOS"), options);
	assert.equal(edited.isError, undefined);
	const after = readFileSync(join(dir, "crlf.txt"));
	assert.deepEqual([...after.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
	const text = after.toString("utf8");
	assert.equal(text, "\uFEFFuno\r\nDOS\r\ntres\r\n");
	assert.equal(/(^|[^\r])\n/.test(text.slice(1)), false, "no lone LF was introduced");

	// package.json is allowed, with the warning about /pruebas approvals.
	writeFileSync(join(dir, "package.json"), '{"name":"x"}');
	const pkg = await callDelegateTool(edit("package.json", '"x"', '"y"'), options);
	assert.equal(pkg.isError, undefined);
	assert.match(resultText(pkg), /pruebas/);
});

test("manos: every forbidden route is refused and junction paths leaving the project are refused", async (t) => {
	withHome(t);
	const dir = folder(t);
	const options = base(dir);
	const forbidden = [
		".git/config", ".env", ".env.local", "src/credentials.json", "id_rsa", "server.key",
		".idu/a.json", "node_modules/pkg/a.js", "dist/a.js", "pnpm-lock.yaml", "package-lock.json",
		".claude/settings.json", ".mcp.json", ".mcp/server.json", ".husky/pre-commit",
		".github/workflows/ci.yml", "hooks/pre-commit", "hooks.json",
	];
	for (const file of forbidden) {
		const full = join(dir, file);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, "x\n");
		const result = await callDelegateTool(edit(file, "x", "y"), options);
		assert.equal(result.isError, true, file);
		assert.match(resultText(result), /not allowed|outside/, file);
		assert.equal(readFileSync(full, "utf8"), "x\n", file);
	}
	const outside = folder(t);
	writeFileSync(join(outside, "fuera.txt"), "x\n");
	try {
		symlinkSync(outside, join(dir, "salida"), "junction");
		const through = await callDelegateTool(edit("salida/fuera.txt", "x", "y"), options);
		assert.equal(through.isError, true);
		assert.match(resultText(through), /inside the folder/);
		const fresh = await callDelegateTool(edit("salida/nuevo.txt", "", "y"), options);
		assert.equal(fresh.isError, true);
		assert.equal(readFileSync(join(outside, "fuera.txt"), "utf8"), "x\n");
		assert.equal(existsSync(join(outside, "nuevo.txt")), false);
	} catch (err) {
		if (err instanceof assert.AssertionError) throw err;
		t.skip("junctions unavailable here");
	}
});

test("manos: a changed file is refused, undo restores only the last edit if it is unchanged, and records are direct", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const records: PodaDelegationRecord[] = [];
	const options = base(dir, { ledger: ledgerOf(records) });
	writeFileSync(join(dir, "a.txt"), "x\n");
	const raced = base(dir, { beforeEditWrite: () => writeFileSync(join(dir, "a.txt"), "y\n") });
	const changed = await callDelegateTool(edit("a.txt", "x", "z"), raced);
	assert.equal(changed.isError, true);
	assert.match(resultText(changed), /changed/);
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "y\n");

	const first = await callDelegateTool(edit("b.txt", "", "uno\n"), options);
	assert.equal(first.isError, undefined);
	const second = await callDelegateTool(edit("b.txt", "uno", "dos"), options);
	assert.equal(second.isError, undefined);
	assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "dos\n");
	const undo1 = await callDelegateTool({ action: "undo" }, options);
	assert.equal(undo1.isError, undefined);
	assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "uno\n");
	const undo2 = await callDelegateTool({ action: "undo" }, options);
	assert.equal(undo2.isError, undefined);
	assert.equal(existsSync(join(dir, "b.txt")), false);
	assert.equal((await callDelegateTool({ action: "undo" }, options)).isError, true);

	const third = await callDelegateTool(edit("c.txt", "", "uno\n"), options);
	assert.equal(third.isError, undefined);
	writeFileSync(join(dir, "c.txt"), "otra\n");
	const undoChanged = await callDelegateTool({ action: "undo" }, options);
	assert.equal(undoChanged.isError, true);
	assert.match(resultText(undoChanged), /changed/);
	assert.equal(readFileSync(join(dir, "c.txt"), "utf8"), "otra\n");
	assert.ok(records.some((record) => record.kind === "direct" && record.direct === "edit" && record.file === "b.txt"));
	assert.ok(records.some((record) => record.kind === "direct" && record.direct === "undo"));
	assert.equal(records.some((record) => record.kind === "run"), false);
	assert.equal(home.length > 0, true);
});

test("manos: an agent writing blocks direct actions, a new secret or redacted old is refused, and limits hold", async (t) => {
	withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "a.txt"), "x\n");
	const writing = await callDelegateTool(edit("a.txt", "x", "y"), base(dir, { writing: { count: 1 } }));
	assert.equal(writing.isError, true);
	assert.match(resultText(writing), /agent is writing/i);
	const busy = await callDelegateTool(edit("a.txt", "x", "y"), base(dir, { busy: new Map([["work-1", 1]]) }));
	assert.equal(busy.isError, true);
	assert.match(resultText(busy), /agent is writing/i);
	const reader = await callDelegateTool(edit("a.txt", "x", "y"), base(dir, { busy: new Map([["explore-1", 1]]) }));
	assert.equal(reader.isError, undefined);
	writeFileSync(join(dir, "a.txt"), "x\n");

	const secret = await callDelegateTool(edit("a.txt", "x", "API_KEY=supersecreto123456789"), base(dir));
	assert.equal(secret.isError, true);
	assert.match(resultText(secret), /secret/i);
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "x\n");
	const redacted = await callDelegateTool(edit("a.txt", "[REDACTED]", "y"), base(dir));
	assert.equal(redacted.isError, true);
	assert.match(resultText(redacted), /redacted/i);

	const lines = (count: number): string => Array.from({ length: count }, (_, index) => `linea ${index}`).join("\n");
	const big = await callDelegateTool(edit("big.txt", "", lines(201)), base(dir));
	assert.equal(big.isError, true);
	assert.match(resultText(big), /200 lines/);
	const exact = await callDelegateTool(edit("big.txt", "", lines(200)), base(dir));
	assert.equal(exact.isError, undefined);

	const options = base(dir);
	for (let n = 0; n < 20; n++) {
		const result = await callDelegateTool(edit("counter.txt", n === 0 ? "" : String(n - 1), String(n)), options);
		assert.equal(result.isError, undefined, `edit ${n}`);
	}
	const over = await callDelegateTool(edit("counter.txt", "19", "20"), options);
	assert.equal(over.isError, true);
	assert.match(resultText(over), /20 direct edits/);
});

test("manos: only approved scripts run, their fingerprint keeps them current, failures and redaction are bounded, and timeout kills the tree", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const pkg = {
		scripts: {
			ok: 'node -e "console.log(\'hola\')"',
			fail: 'node -e "console.error(\'boom error\'); process.exit(1)"',
			secret: 'node -e "console.log(\'API_KEY=supersecreto123456789\')"',
			sleep: 'node -e "setTimeout(()=>{}, 5000)"',
		},
	};
	writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
	assert.deepEqual(readPackageScripts(dir).map((entry) => entry.name), ["fail", "ok", "secret", "sleep"]);
	assert.equal(isScriptApproved(dir, "ok", home), false);
	const unapproved = await callDelegateTool({ action: "test", run: "ok" }, base(dir));
	assert.equal(unapproved.isError, true);
	assert.match(resultText(unapproved), /not approved/);
	assert.match(resultText(unapproved), /\/pruebas/);
	const withFile = await callDelegateTool({ action: "test", run: "ok", file: "x" }, base(dir));
	assert.equal(withFile.isError, true);
	assert.match(resultText(withFile), /only `run`/);

	approveTest(dir, "ok", home);
	assert.equal(approvedTestNames(dir, home).ok !== undefined, true);
	const passed = await callDelegateTool({ action: "test", run: "ok" }, base(dir));
	assert.equal(passed.isError, undefined, resultText(passed));
	assert.match(resultText(passed), /test ok: passed/);
	assert.match(resultText(passed), /hola/);
	assert.match(resultText(passed), /s \(/);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { ...pkg.scripts, ok: `${pkg.scripts.ok};` } }));
	assert.equal(isScriptApproved(dir, "ok", home), false);
	const changed = await callDelegateTool({ action: "test", run: "ok" }, base(dir));
	assert.equal(changed.isError, true);
	assert.match(resultText(changed), /changed since it was approved/);
	approveTest(dir, "fail", home);
	const failed = await callDelegateTool({ action: "test", run: "fail" }, base(dir));
	assert.equal(failed.isError, true);
	assert.match(resultText(failed), /test fail: failed/);
	assert.match(resultText(failed), /boom error/);
	approveTest(dir, "secret", home);
	const secret = await callDelegateTool({ action: "test", run: "secret" }, base(dir));
	assert.equal(secret.isError, undefined, resultText(secret));
	assert.equal(resultText(secret).includes("supersecreto123456789"), false);
	assert.match(resultText(secret), /REDACTED|\*\*\*\*/);
	approveTest(dir, "ok", home);
	const long = await callDelegateTool({ action: "test", run: "ok" }, base(dir));
	assert.ok(resultText(long).length <= 6_000);
	approveTest(dir, "sleep", home);
	const startedAt = Date.now();
	const timedOut = await callDelegateTool({ action: "test", run: "sleep" }, base(dir, { testTimeoutMs: 300 }));
	const elapsed = Date.now() - startedAt;
	assert.equal(timedOut.isError, true);
	assert.match(resultText(timedOut), /timed out/);
	assert.match(resultText(timedOut), /killed/);
	assert.ok(elapsed < 7_000, `timeout returned in ${elapsed} ms`);
});

test("manos: /manos si, siempre and no manage session or folder permission, /pruebas approves scripts, and the turn env carries it", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node -e 0" } }));
	const sent: { readonly manos?: boolean }[] = [];
	const make = () => {
		let state: PodaChatState;
		const host: PodaConversationHost = {
			chat: () => state,
			setChat: (change) => void (state = { ...state, ...change }),
			notify: () => {},
			openMissions: () => {},
			openKeys: () => {},
			quit: () => {},
		};
		const agents = { list: () => AGENTS, send: () => ({ cancel: () => {}, done: new Promise<PodaAgentReply>(() => {}) }) } as unknown as PodaAgentPort;
		const orchestrator: PodaOrchestratorPort = {
			clis: () => [{ name: "claude", available: true, clean: true }],
			send: (params) => {
				sent.push({ manos: params.manos });
				return { cancel: () => {}, done: new Promise(() => {}) } as PodaOrchestratorCall;
			},
		};
		const deps = { agents, orchestrator, info: {} as PodaConversationDeps["info"], workingDir: dir, branch: null, isSecret: () => false, guardOk: () => true } as PodaConversationDeps;
		const conv = new PodaConversation(host, deps);
		state = conv.initialChat();
		const type = async (text: string) => {
			for (const char of text) conv.press(char, { name: char.toLowerCase() });
			conv.press("\r", { name: "return" });
			await new Promise((resolve) => setImmediate(resolve));
		};
		return { conv, type, getState: () => state };
	};

	const a = make();
	await a.type("/manos");
	assert.match(a.getState().entries.at(-1)!.text, /Manos: apagado/);
	await a.type("/manos si");
	assert.match(a.getState().entries.at(-1)!.text, /solo en esta sesión/);
	await a.type("hola");
	assert.equal(sent.at(-1)!.manos, true);
	await a.type("/pruebas");
	const picker = a.getState().picker as PodaPicker;
	assert.equal(picker.kind, "tests");
	assert.deepEqual(picker.items.map((item) => item.id), ["test"]);
	a.conv.press("\r", { name: "return" });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(isScriptApproved(dir, "test", home), true);
	assert.equal(existsSync(join(home, "poda", "pruebas.json")), true);

	const b = make();
	await b.type("/manos siempre");
	assert.equal(isManosSaved(dir, home), true);
	await b.type("otra");
	assert.equal(sent.at(-1)!.manos, true);
	const c = make();
	await c.type("/manos");
	assert.match(c.getState().entries.at(-1)!.text, /carpeta/);
	await c.type("/manos no");
	assert.equal(isManosSaved(dir, home), false);
	await c.type("tercera");
	assert.equal(sent.at(-1)!.manos, false);
	const d = make();
	await d.type("cuarta");
	assert.equal(sent.at(-1)!.manos, false);

	const config = JSON.parse(readFileSync(writeIduDoMcpConfig(folder(t), { manos: true }), "utf8")) as { mcpServers: { "idu-pi": { env: Record<string, string> } } };
	assert.equal(config.mcpServers["idu-pi"].env.PODA_DO_MANOS, "1");
	const closed = JSON.parse(readFileSync(writeIduDoMcpConfig(folder(t)), "utf8")) as { mcpServers: { "idu-pi": { env: Record<string, string> } } };
	assert.equal(closed.mcpServers["idu-pi"].env.PODA_DO_MANOS, "0");
});

test("manos: a clean session still declares only idu_do, with edit/undo/test as actions of that one tool", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const lines: Record<string, unknown>[] = [];
	output.on("data", (chunk: Buffer) => void lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)));
	const server = runDelegateServer({ input, output, options: { port: port(), workingDir: process.cwd(), clean: true } });
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
	await new Promise((resolve) => setTimeout(resolve, 20));
	input.end();
	await server;
	const listed = lines.find((line) => line.id === 2) as { result?: { tools?: { name: string; inputSchema: { properties: Record<string, unknown> } }[] } };
	assert.equal(listed.result?.tools?.length, 1);
	assert.equal(listed.result?.tools?.[0]?.name, "idu_do");
	assert.equal("edit" in (listed.result?.tools?.[0]?.inputSchema.properties ?? {}), true);
	assert.deepEqual(PODA_DO_TOOL.inputSchema.properties.action.enum, ["start", "list", "check", "wait", "stop", "edit", "undo", "test"]);
});

test("manos: the screen activity names edit and test, and an audit citing a directly edited file blames the orchestrator, not an agent", () => {
	assert.match(toolLine("idu_do", { action: "edit", edit: { file: "src/a.ts", old: "x", new: "y" } }), /edit src\/a\.ts/);
	assert.match(toolLine("idu_do", { action: "test", run: "unit" }), /test unit/);
	assert.match(toolLine("idu_do", { action: "undo" }), /undo/);
	const now = Date.now();
	const parent = "poda-terminal:t:1";
	const history: PodaDelegationRecord[] = [
		{ v: 1, at: new Date(now - 5_000).toISOString(), kind: "run", parent, asked: "work-1", slot: "work-1", ranSlot: "work-1", words: [], needHash: "h", files: 0, labels: [], runId: "IDU-w1", wrote: true, changed: ["src/a.ts"], outcome: "finished" },
		{ v: 1, at: new Date(now - 1_000).toISOString(), kind: "direct", parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], direct: "edit", file: "src/a.ts", changed: ["src/a.ts"], wrote: true, ok: true },
	];
	const split = attributeDefects(history, parent, now, "audita", "- High — `src/a.ts:2`: bad line", false);
	assert.deepEqual([split.attributed, split.orchestrator, split.unattributed], [{}, 0, 1], "agent and orchestrator changed the same file: ambiguous");
});

test("manos: the approved-test temp folder is a run-tmp folder and is cleaned after the run", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { show: 'node -e "console.log(\'TMPDIR=\'+process.env.TEMP)"' } }));
	approveTest(dir, "show", home);
	const result = await callDelegateTool({ action: "test", run: "show" }, base(dir));
	assert.equal(result.isError, undefined, resultText(result));
	const shown = /^TMPDIR=(\S+)$/m.exec(resultText(result))?.[1] ?? "";
	assert.match(shown, /run-tmp/i);
	assert.equal(existsSync(shown), false);
});
