import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { callDelegateTool, PODA_DO_TOOL, runDelegateServer } from "../src/poda/terminal/delegate-server.js";
import { writeIduDoMcpConfig } from "../src/poda/terminal/orchestrator.js";
import { approveTest, approvedScripts, approvedTestNames, isManosOn, isScriptApproved, MANOS_ENV, readPackageScripts, setManos } from "../src/poda/terminal/manos.js";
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

test("manos: off unless the screen says so, and without permission each direct action answers with /manos in one sentence", async (t) => {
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
	assert.doesNotMatch(listedOff, /do it yourself/);
	const listedOn = resultText(await callDelegateTool({}, base(dir)));
	assert.match(listedOn, /^You decide: small and clear, do it yourself with edit\/test .*work-\*\.$/m);
});

test("manos: the screen has it on from the start; a no is kept by folder, and a file that cannot be read counts as a no", (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const other = folder(t);
	assert.equal(isManosOn(dir, home), true);
	setManos(dir, false, home);
	assert.deepEqual([isManosOn(dir, home), isManosOn(other, home)], [false, true]);
	setManos(other, true, home);
	assert.equal(isManosOn(dir, home), false, "another folder does not forget it");
	setManos(dir, true, home);
	assert.equal(isManosOn(dir, home), true);
	writeFileSync(join(home, "poda", "manos.json"), "{broken");
	assert.equal(isManosOn(dir, home), false);
	assert.throws(() => setManos(dir, true, home), /no se puede leer|no lo sobrescribo/);
	assert.equal(readFileSync(join(home, "poda", "manos.json"), "utf8"), "{broken", "an unreadable file is not overwritten");
});

test("manos: a check committed in git runs without /pruebas; one that is new, changed or not a check does not", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const git = (...args: string[]) => childProcess.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "ignore", windowsHide: true });
	const scripts: Record<string, string> = { test: "npm run inner", inner: "node -e 0", "test:watch": "node -e 0", deploy: "node -e 0", lint: "node -e 0" };
	const write = () => writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
	write();
	assert.equal(isScriptApproved(dir, "lint", home), false, "without git nothing says it is the project's");
	git("init");
	git("add", "package.json");
	git("commit", "--no-verify", "-m", "x");
	assert.deepEqual(["test", "lint", "inner", "test:watch", "deploy"].map((name) => isScriptApproved(dir, name, home)), [true, true, false, false, false]);
	const passed = await callDelegateTool({ action: "test", run: "lint" }, base(dir));
	assert.equal(passed.isError, undefined, resultText(passed));
	// Any change to the scripts object, even one lint does not call, stops every factory check.
	scripts.inner = "node -e 1";
	scripts.check = "node -e 0";
	write();
	assert.deepEqual(["test", "check", "lint"].map((name) => isScriptApproved(dir, name, home)), [false, false, false]);
	const refused = await callDelegateTool({ action: "test", run: "test" }, base(dir));
	assert.match(resultText(refused), /not approved/);
});

test("manos: a factory check needs the whole scripts object equal to HEAD, a safe name, and git without repo pointers from the environment", (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const other = folder(t);
	const git = (...args: string[]) => childProcess.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "ignore", windowsHide: true });
	const scripts: Record<string, string> = {
		test: "npm -s run x && corepack@latest pnpm run y",
		x: "node -e 0",
		y: "node -e 0",
		"lint ok": "node -e 0",
		"lint/x": "node -e 0",
	};
	const write = () => writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
	write();
	git("init");
	git("add", "package.json");
	git("commit", "--no-verify", "-m", "x");
	assert.deepEqual(["test", "x", "y"].map((name) => isScriptApproved(dir, name, home)), [true, false, false]);
	assert.equal(isScriptApproved(dir, "lint ok", home), false, "spaces are not allowed in a check name");
	assert.equal(isScriptApproved(dir, "lint/x", home), false, "slashes are not allowed in a check name");
	// Adding any script changes the whole scripts object, even one the check never calls.
	scripts.extra = "node -e 0";
	write();
	assert.equal(isScriptApproved(dir, "test", home), false);
	delete scripts.extra;
	write();
	assert.equal(isScriptApproved(dir, "test", home), true);
	// A GIT_DIR or GIT_WORK_TREE from the environment does not change which HEAD is read.
	const previous = {
		dir: process.env.GIT_DIR,
		work: process.env.GIT_WORK_TREE,
		index: process.env.GIT_INDEX_FILE,
		objects: process.env.GIT_OBJECT_DIRECTORY,
	};
	process.env.GIT_DIR = join(other, ".git");
	process.env.GIT_WORK_TREE = other;
	process.env.GIT_INDEX_FILE = join(other, "index");
	process.env.GIT_OBJECT_DIRECTORY = join(other, "objects");
	t.after(() => {
		const restore = (key: string, value: string | undefined) => {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		};
		restore("GIT_DIR", previous.dir);
		restore("GIT_WORK_TREE", previous.work);
		restore("GIT_INDEX_FILE", previous.index);
		restore("GIT_OBJECT_DIRECTORY", previous.objects);
	});
	assert.equal(isScriptApproved(dir, "test", home), true);
});

test("manos: factory approval compares the complete scripts object, including entries the list discards", (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const git = (...args: string[]) => childProcess.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "ignore", windowsHide: true });
	const head: Record<string, unknown> = { test: "node -e 0" };
	const write = (scripts: Record<string, unknown>) => writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
	write(head);
	git("init");
	git("add", "package.json");
	git("commit", "--no-verify", "-m", "x");
	assert.equal(isScriptApproved(dir, "test", home), true);
	// An empty-name script (discarded by readPackageScripts) that HEAD does not have still blocks factory approval.
	write({ ...head, "": "node -e 1" });
	assert.deepEqual(readPackageScripts(dir).map((entry) => entry.name), ["test"]);
	assert.equal(isScriptApproved(dir, "test", home), false);
	assert.deepEqual([...approvedScripts(dir, home)], []);
	assert.deepEqual([...approvedScripts(dir, home, readPackageScripts(dir))], []);
	// A >200-char name (also discarded) blocks too.
	write({ ...head, ["a".repeat(201)]: "node -e 1" });
	assert.deepEqual(readPackageScripts(dir).map((entry) => entry.name), ["test"]);
	assert.equal(isScriptApproved(dir, "test", home), false);
	// A non-string value means scripts is not a plain object of strings: factory approval is refused.
	write({ test: "node -e 0", extra: 42 });
	assert.equal(isScriptApproved(dir, "test", home), false);
	// Back to HEAD: approved again.
	write(head);
	assert.equal(isScriptApproved(dir, "test", home), true);
});

test("manos: approvedScripts reads HEAD once for the whole list", (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const git = (...args: string[]) => childProcess.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "ignore", windowsHide: true });
	const scripts: Record<string, string> = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`test:${index}`, "node -e 0"]));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
	git("init");
	git("add", "package.json");
	git("commit", "--no-verify", "-m", "x");
	const original = childProcess.execFileSync;
	let shows = 0;
	t.mock.method(childProcess, "execFileSync", ((...args: unknown[]) => {
		if (args[0] === "git" && Array.isArray(args[1]) && args[1].includes("show")) shows += 1;
		return Reflect.apply(original, childProcess, args);
	}) as unknown as typeof childProcess.execFileSync);
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const approved = approvedScripts(dir, home);
	assert.equal(approved.size, 12);
	assert.equal(shows, 1, "one git show for the whole list");
});

test("manos: edit creates and replaces exact text once, preserving CRLF and BOM, and rejects repeated text", async (t) => {
	withHome(t);
	const dir = folder(t);
	const options = base(dir);
	const created = await callDelegateTool(edit("nuevo.txt", "", "uno\ndos\n"), options);
	assert.equal(created.isError, undefined);
	assert.equal(readFileSync(join(dir, "nuevo.txt"), "utf8"), "uno\ndos\n");
	assert.equal(resultText(created), "edited nuevo.txt:1-2 (+2 -0)", "it does not repeat what was just written");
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
	assert.match(resultText(pkg), /^edited package\.json:1 \(\+1 -1\)\nNote: .*pruebas/);
});

test("manos: an edit answers where the change is, whatever its size, and `look` gives the content back from there", async (t) => {
	withHome(t);
	const dir = folder(t);
	const options = base(dir);
	writeFileSync(join(dir, "a.ts"), "uno\r\ndos\r\ntres\r\ncuatro\r\n");
	const long = Array.from({ length: 60 }, (_, n) => `const linea${n} = ${n};`).join("\n");
	const grown = resultText(await callDelegateTool(edit("a.ts", "dos\ntres", long), options));
	assert.equal(grown, "edited a.ts:2-61 (+60 -2)");
	const seen = resultText(await callDelegateTool({ look: /^edited (\S+)/.exec(grown)![1]! }, options));
	assert.match(seen, /2: const linea0 = 0;/);
	assert.match(seen, /61: const linea59 = 59;/);
	assert.doesNotMatch(seen, /uno|cuatro/, "exactly what was written");
	// A removal has no new lines: the line that is left there.
	assert.equal(resultText(await callDelegateTool(edit("a.ts", "cuatro\n", ""), options)), "edited a.ts:62 (+0 -1)");
	// What went wrong is still said in full, and undo works the same.
	assert.match(resultText(await callDelegateTool(edit("a.ts", "no está", "x"), options)), /was not found in a\.ts/);
	assert.match(resultText(await callDelegateTool({ action: "undo" }, options)), /^undid the direct edit of a\.ts/);
	assert.match(readFileSync(join(dir, "a.ts"), "utf8"), /cuatro\r\n$/);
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

test("manos: an agent writing blocks direct actions, a new secret or redacted old is refused, and edits have no quota", async (t) => {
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
	const big = await callDelegateTool(edit("big.txt", "", lines(1_500)), base(dir));
	assert.equal(big.isError, undefined);
	assert.equal(readFileSync(join(dir, "big.txt"), "utf8"), lines(1_500));
	assert.ok(resultText(big).length < 2_000, "a long edit still answers short");

	// A quota that ran out half way left a change unfinished and the project broken.
	const options = base(dir);
	for (let n = 0; n < 120; n++) {
		const result = await callDelegateTool(edit("counter.txt", n === 0 ? "" : `<${n - 1}>`, `<${n}>`), options);
		assert.equal(result.isError, undefined, `edit ${n}`);
	}
	assert.equal(readFileSync(join(dir, "counter.txt"), "utf8"), "<119>");
	for (let n = 0; n < 120; n++) assert.equal((await callDelegateTool({ action: "undo" }, options)).isError, undefined, `undo ${n}`);
	assert.equal(existsSync(join(dir, "counter.txt")), false, "every edit of the turn can be undone");
});

test("manos: a test can run only some files, and nothing else reaches the script", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "show.mjs"), "console.log(`args=${JSON.stringify(process.argv.slice(2))}`);\n");
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { show: "node show.mjs" } }));
	mkdirSync(join(dir, "test"));
	for (const name of ["a.test.ts", "b.test.ts", "con espacio.test.ts"]) writeFileSync(join(dir, "test", name), "");
	approveTest(dir, "show", home);
	const run = async (files?: unknown): Promise<string> => resultText(await callDelegateTool({ action: "test", run: "show", ...(files === undefined ? {} : { files }) }, base(dir)));
	assert.match(await run(), /^test show: passed[\s\S]*args=\[\]/);
	const some = await run(["test/a.test.ts", "test\\b.test.ts"]);
	assert.match(some, /^test show \(only test\/a\.test\.ts, test\/b\.test\.ts\): passed/);
	assert.ok(some.includes('args=["test/a.test.ts","test/b.test.ts"]'), some);
	for (const bad of [["--test-reporter=x"], ["../fuera.test.ts"], ["test/no-existe.test.ts"], ["test"], ["show.mjs"], ["test/con espacio.test.ts"], [3], "test/a.test.ts", Array(21).fill("test/a.test.ts")]) {
		assert.doesNotMatch(await run(bad), /^test show/, JSON.stringify(bad));
	}
});

test("manos: only approved scripts run, their fingerprint keeps them current, failures and redaction are bounded, and timeout kills the tree", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const pkg = {
		scripts: {
			ok: 'node -e "console.log(\'hola\')"',
			fail: 'node -e "console.error(\'boom error\'); process.exit(1)"',
			secret: 'node -e "console.log(\'API_KEY=supersecreto123456789\')"',
			sleep: 'node -e "setTimeout(()=>{}, 30000)"',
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
	// While npm is still starting what it runs: what is born during the stop ends too.
	const timedOut = await callDelegateTool({ action: "test", run: "sleep" }, base(dir, { testTimeoutMs: 300 }));
	const elapsed = Date.now() - startedAt;
	assert.equal(timedOut.isError, true);
	assert.match(resultText(timedOut), /timed out/);
	assert.match(resultText(timedOut), /killed/);
	assert.ok(elapsed < 10_000, `timeout returned in ${elapsed} ms`);
});

test("manos: on from the start, /manos no and si are kept by folder, /pruebas approves scripts, and the turn env carries it", async (t) => {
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
	assert.match(a.getState().entries.at(-1)!.text, /Manos: encendido/);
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
	await b.type("/manos no");
	assert.equal(isManosOn(dir, home), false);
	await b.type("tercera");
	assert.equal(sent.at(-1)!.manos, false);
	const c = make();
	await c.type("cuarta");
	assert.equal(sent.at(-1)!.manos, false, "the no is remembered");
	const d = make();
	await d.type("/manos si");
	assert.equal(isManosOn(dir, home), true);
	await d.type("quinta");
	assert.equal(sent.at(-1)!.manos, true);
	const e = make();
	await e.type("/manos no");
	assert.equal(isManosOn(dir, home), false);
	const f = make();
	await f.type("/manos siempre");
	assert.equal(isManosOn(dir, home), true, "/manos siempre turns it on as si");
	await f.type("sexta");
	assert.equal(sent.at(-1)!.manos, true);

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
	for (const until = Date.now() + 5_000; lines.length < 2 && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 10));
	input.end();
	await server;
	const listed = lines.find((line) => line.id === 2) as { result?: { tools?: { name: string; inputSchema: { properties: Record<string, unknown> } }[] } };
	assert.equal(listed.result?.tools?.length, 1);
	assert.equal(listed.result?.tools?.[0]?.name, "idu_do");
	assert.equal("edit" in (listed.result?.tools?.[0]?.inputSchema.properties ?? {}), true);
	assert.deepEqual(PODA_DO_TOOL.inputSchema.properties.action.enum, ["start", "list", "check", "wait", "stop", "edit", "undo", "test", "add", "remove"]);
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

test("manos: forbidden paths also check the real ancestor path, colons, trailing dot or space and short-name aliases", async (t) => {
	withHome(t);
	const dir = folder(t);
	const options = base(dir);
	mkdirSync(join(dir, ".git"), { recursive: true });
	writeFileSync(join(dir, ".git", "config"), "x\n");
	const junctionType = process.platform === "win32" ? "junction" : "dir";
	try {
		symlinkSync(join(dir, ".git"), join(dir, "enlace"), junctionType);
		const throughLink = await callDelegateTool(edit("enlace/config", "x", "y"), options);
		assert.equal(throughLink.isError, true);
		assert.match(resultText(throughLink), /not allowed/);
		assert.equal(readFileSync(join(dir, ".git", "config"), "utf8"), "x\n");
	} catch (err) {
		if (err instanceof assert.AssertionError) throw err;
		t.skip("junctions unavailable here");
		return;
	}
	mkdirSync(join(dir, "normal"), { recursive: true });
	writeFileSync(join(dir, "normal", "a.txt"), "x\n");
	symlinkSync(join(dir, "normal"), join(dir, "ALIAS~1"), junctionType);
	const shortAlias = await callDelegateTool(edit("ALIAS~1/a.txt", "x", "y"), options);
	assert.equal(shortAlias.isError, true);
	assert.match(resultText(shortAlias), /short names|not allowed/);
	assert.equal(readFileSync(join(dir, "normal", "a.txt"), "utf8"), "x\n");

	writeFileSync(join(dir, "a.txt"), "x\n");
	const stream = await callDelegateTool(edit("a.txt:stream", "x", "y"), options);
	assert.equal(stream.isError, true);
	assert.match(resultText(stream), /not allowed/);
	const trailingDot = await callDelegateTool(edit(".git./x.txt", "", "y"), options);
	assert.equal(trailingDot.isError, true);
	assert.match(resultText(trailingDot), /not allowed/);
	const trailingSpace = await callDelegateTool(edit("normal /x.txt", "", "y"), options);
	assert.equal(trailingSpace.isError, true);
	assert.match(resultText(trailingSpace), /not allowed/);
});

test("manos: every hidden folder is protected except .github outside workflows", async (t) => {
	withHome(t);
	const dir = folder(t);
	const options = base(dir);
	for (const file of [".agents/a.txt", ".pi/a.txt", ".vscode/a.txt", ".codex/a.txt", ".opencode/a.txt", ".commandcode/a.txt", ".github/workflows/ci.yml"]) {
		const full = join(dir, file);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, "x\n");
		const result = await callDelegateTool(edit(file, "x", "y"), options);
		assert.equal(result.isError, true, file);
		assert.match(resultText(result), /not allowed/, file);
		assert.equal(readFileSync(full, "utf8"), "x\n", file);
	}
	mkdirSync(join(dir, ".github"), { recursive: true });
	writeFileSync(join(dir, ".github", "ok.txt"), "x\n");
	const allowed = await callDelegateTool(edit(".github/ok.txt", "x", "y"), options);
	assert.equal(allowed.isError, undefined, resultText(allowed));
	assert.equal(readFileSync(join(dir, ".github", "ok.txt"), "utf8"), "y\n");
});

test("manos: a file that is not valid UTF-8 is refused instead of being rewritten", async (t) => {
	withHome(t);
	const dir = folder(t);
	const before = Buffer.from([0x61, 0xff, 0x62]);
	writeFileSync(join(dir, "latin.txt"), before);
	const result = await callDelegateTool(edit("latin.txt", "a", "z"), base(dir));
	assert.equal(result.isError, true);
	assert.match(resultText(result), /UTF-8/i);
	assert.deepEqual(readFileSync(join(dir, "latin.txt")), before);
});

test("manos: atomic write preserves the existing file mode and uses the normal mode when creating", async (t) => {
	withHome(t);
	const dir = folder(t);
	const file = join(dir, "mode.txt");
	writeFileSync(file, "x\n");
	const mode = process.platform === "win32" ? 0o444 : 0o640;
	chmodSync(file, mode);
	const edited = await callDelegateTool(edit("mode.txt", "x", "y"), base(dir));
	assert.equal(edited.isError, undefined, resultText(edited));
	assert.equal(readFileSync(file, "utf8"), "y\n");
	assert.equal(statSync(file).mode & 0o777, mode);
	const created = await callDelegateTool(edit("nuevo.txt", "", "hola\n"), base(dir));
	assert.equal(created.isError, undefined, resultText(created));
	if (process.platform !== "win32") assert.notEqual(statSync(join(dir, "nuevo.txt")).mode & 0o777, 0o600);
});

test("manos: repeated text is also found when occurrences overlap", async (t) => {
	withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "overlap.txt"), "aaa\n");
	const result = await callDelegateTool(edit("overlap.txt", "aa", "b"), base(dir));
	assert.equal(result.isError, true);
	assert.match(resultText(result), /more than once/);
	assert.equal(readFileSync(join(dir, "overlap.txt"), "utf8"), "aaa\n");
});

test("manos: the test fingerprint covers pre/post and invoked package scripts, and old approvals stop matching", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const scripts: Record<string, string> = {
		suite: "npm run child && corepack pnpm run deep",
		presuite: "node -e 0",
		postsuite: "node -e 0",
		child: "node -e 1",
		prechild: "node -e 1",
		deep: "node -e 2",
		test: "node -e 0",
		runner: "npm test",
		plain: "node -e 0",
	};
	const writeScripts = (): void => writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
	writeScripts();
	approveTest(dir, "suite", home);
	assert.equal(isScriptApproved(dir, "suite", home), true);
	for (const [name, change] of [
		["deep", (value: string) => `${value};`],
		["child", (value: string) => `${value};`],
		["presuite", (value: string) => `${value};`],
		["postsuite", (value: string) => `${value};`],
	] as const) {
		const original = scripts[name]!;
		scripts[name] = change(original);
		writeScripts();
		assert.equal(isScriptApproved(dir, "suite", home), false, `${name} changed`);
		const refused = await callDelegateTool({ action: "test", run: "suite" }, base(dir));
		assert.equal(refused.isError, true, `${name} changed`);
		assert.match(resultText(refused), /changed since it was approved/);
		scripts[name] = original;
		writeScripts();
	}
	assert.equal(isScriptApproved(dir, "suite", home), true);
	approveTest(dir, "runner", home);
	assert.equal(isScriptApproved(dir, "runner", home), true);
	scripts.test = "node -e 9";
	writeScripts();
	assert.equal(isScriptApproved(dir, "runner", home), false, "npm test includes the test script");
	scripts.test = "node -e 0";
	writeScripts();

	approveTest(dir, "plain", home);
	const savedPath = join(home, "poda", "pruebas.json");
	const saved = JSON.parse(readFileSync(savedPath, "utf8")) as { folders: Record<string, Record<string, string>> };
	for (const folderTests of Object.values(saved.folders)) {
		if (folderTests.plain) folderTests.plain = createHash("sha256").update(scripts.plain!).digest("hex");
	}
	writeFileSync(savedPath, JSON.stringify(saved));
	assert.equal(isScriptApproved(dir, "plain", home), false, "old script-only approvals no longer match");
});

test("manos: the test process does not inherit PODA_* or IDU_* (except IDU_HOME) and keeps one TEMP/TMP/TMPDIR", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const previousPoda = process.env.PODA_TEST_SECRET;
	const previousIdu = process.env.IDU_FOO;
	process.env.PODA_TEST_SECRET = "secret";
	process.env.IDU_FOO = "bar";
	t.after(() => {
		if (previousPoda === undefined) delete process.env.PODA_TEST_SECRET;
		else process.env.PODA_TEST_SECRET = previousPoda;
		if (previousIdu === undefined) delete process.env.IDU_FOO;
		else process.env.IDU_FOO = previousIdu;
	});
	const code = "const e=process.env; console.log(JSON.stringify({poda:e.PODA_TEST_SECRET||null,iduFoo:e.IDU_FOO||null,iduHome:e.IDU_HOME||null,keys:Object.keys(e).filter(k=>{const u=k.toUpperCase();return u==='TEMP'||u==='TMP'||u==='TMPDIR';}).sort(),temp:e.TEMP,tmp:e.TMP,tmpdir:e.TMPDIR}))";
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { env: `node -e "${code}"` } }));
	approveTest(dir, "env", home);
	const result = await callDelegateTool({ action: "test", run: "env" }, base(dir));
	assert.equal(result.isError, undefined, resultText(result));
	const line = resultText(result).split(/\r?\n/).find((entry) => entry.trim().startsWith("{"));
	assert.ok(line, resultText(result));
	const shown = JSON.parse(line!) as { poda: string | null; iduFoo: string | null; iduHome: string | null; keys: string[]; temp: string; tmp: string; tmpdir: string };
	assert.equal(shown.poda, null);
	assert.equal(shown.iduFoo, null);
	assert.equal(shown.iduHome, home);
	assert.deepEqual(shown.keys, ["TEMP", "TMP", "TMPDIR"]);
	for (const value of [shown.temp, shown.tmp, shown.tmpdir]) assert.match(value, /run-tmp/i);
});

test("manos: an unconfirmed stop keeps the test exclusion until the tree stop is confirmed", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { sleep: 'node -e "setTimeout(()=>{}, 5000)"' } }));
	approveTest(dir, "sleep", home);
	const testing = { count: 0 };
	let confirmed = false;
	let stops = 0;
	const result = await callDelegateTool(
		{ action: "test", run: "sleep" },
		base(dir, {
			testing,
			testTimeoutMs: 100,
			stopTree: (child: ChildProcess) => {
				stops += 1;
				try {
					child.kill();
				} catch {
					// Already gone.
				}
				return Promise.resolve(confirmed);
			},
		}),
	);
	assert.equal(result.isError, true);
	const said = resultText(result);
	assert.match(said, /timed out/);
	assert.doesNotMatch(said, /killed/);
	assert.match(said, /stop not confirmed|may still be running/i);
	assert.equal(testing.count, 1, "the exclusion stays held while the stop is unconfirmed");
	const blocked = await callDelegateTool(edit("blocked.txt", "", "x"), base(dir, { testing }));
	assert.equal(blocked.isError, true);
	assert.match(resultText(blocked), /test is running/i);
	confirmed = true;
	const until = Date.now() + 10_000;
	while (testing.count > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(testing.count, 0, "released once the stop is confirmed");
	assert.ok(stops >= 2);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(testing.count, 0, "never released twice or negative");
});

test("manos: a failed write leaves a read-only target read-only, and a failed rename restores its mode", async (t) => {
	withHome(t);
	const dir = folder(t);
	const longName = `${"a".repeat(240)}.txt`;
	const longFile = join(dir, longName);
	writeFileSync(longFile, "x\n");
	chmodSync(longFile, 0o444);
	// Windows refuses to replace a read-only file; POSIX replaces it, so a failed replace is forced there.
	const failedWriteOptions = process.platform === "win32" ? base(dir) : base(dir, { beforeRename: () => { throw new Error("rename failed"); } });
	const failedWrite = await callDelegateTool(edit(longName, "x", "y"), failedWriteOptions);
	assert.equal(failedWrite.isError, true);
	assert.equal(readFileSync(longFile, "utf8"), "x\n");
	assert.equal(statSync(longFile).mode & 0o777, 0o444, "the temp is written before the read-only bit is cleared");

	const file = join(dir, "mode.txt");
	writeFileSync(file, "x\n");
	const mode = process.platform === "win32" ? 0o444 : 0o640;
	chmodSync(file, mode);
	const failedRename = await callDelegateTool(
		edit("mode.txt", "x", "y"),
		base(dir, {
			beforeRename: () => {
				throw new Error("rename failed");
			},
		}),
	);
	assert.equal(failedRename.isError, true);
	assert.match(resultText(failedRename), /rename failed/);
	assert.equal(readFileSync(file, "utf8"), "x\n");
	assert.equal(statSync(file).mode & 0o777, mode, "the original mode is restored after a failed rename");
});

test("manos: edit failures creating a parent or reading the target return an error instead of throwing", async (t) => {
	withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "a"), "regular\n");
	const nested = await callDelegateTool(edit("a/b.txt", "", "x\n"), base(dir));
	assert.equal(nested.isError, true);
	assert.match(resultText(nested), /Could not create the folder/i);
	assert.equal(readFileSync(join(dir, "a"), "utf8"), "regular\n");
});

test("manos: a synchronous spawn failure cleans the temp folder, releases the test counter and fails", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { ok: "node -e 0" } }));
	approveTest(dir, "ok", home);
	const testing = { count: 0 };
	t.mock.method(childProcess, "spawn", (() => {
		throw new Error("spawn boom");
	}) as typeof childProcess.spawn);
	syncBuiltinESMExports();
	t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()));
	const result = await callDelegateTool({ action: "test", run: "ok" }, base(dir, { testing }));
	assert.equal(result.isError, true);
	assert.match(resultText(result), /spawn boom/);
	assert.equal(testing.count, 0);
	const root = join(home, "runtime", "run-tmp");
	const folders = existsSync(root) ? readdirSync(root) : [];
	assert.equal(folders.length, 0, "the temporary folder is cleaned");
});

test("manos: an unconfirmed stopped test tree keeps its temporary folder for the sweep", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { sleep: 'node -e "setTimeout(()=>{}, 5000)"' } }));
	approveTest(dir, "sleep", home);
	const result = await callDelegateTool(
		{ action: "test", run: "sleep" },
		base(dir, {
			testTimeoutMs: 100,
			stopTree: (child: { kill(): boolean }) => {
				try {
					child.kill();
				} catch {
					// Already gone.
				}
				return Promise.resolve(false);
			},
		}),
	);
	assert.equal(result.isError, true);
	assert.match(resultText(result), /timed out/);
	const root = join(home, "runtime", "run-tmp");
	const folders = existsSync(root) ? readdirSync(root).filter((name) => name.startsWith("IDU-")) : [];
	assert.equal(folders.length, 1, "the unconfirmed tree leaves its folder to the sweep");
});

test("manos: a running test blocks a writing agent and a writing agent blocks a test", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { slow: 'node -e "setTimeout(()=>{}, 3000)"' } }));
	approveTest(dir, "slow", home);
	const sent: string[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }) => {
			sent.push(slot);
			return {
				cancel: () => {},
				done: Promise.resolve({ ok: true, text: "done", slot, harness: "opencode", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [] }),
			};
		},
	};
	const options = base(dir, { port });
	const runningTest = callDelegateTool({ action: "test", run: "slow" }, options);
	const root = join(home, "runtime", "run-tmp");
	const until = Date.now() + 10_000;
	while (!(existsSync(root) && readdirSync(root).some((name) => name.startsWith("IDU-"))) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
	const blockedAgent = await callDelegateTool({ need: "edita", agent: "work-1" }, options);
	assert.equal(blockedAgent.isError, true);
	assert.match(resultText(blockedAgent), /test is running/i);
	assert.equal(sent.length, 0);
	await runningTest;

	let resolveAgent: ((reply: PodaAgentReply) => void) | null = null;
	const pendingPort: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }) => ({
			cancel: () => {},
			done: new Promise<PodaAgentReply>((resolve) => void (resolveAgent = resolve)),
		}),
	};
	const options2 = base(dir, { port: pendingPort, busy: new Map<string, number>(), writing: { count: 0 }, active: new Set<PodaAgentCall>() });
	const runningAgent = callDelegateTool({ need: "edita", agent: "work-1" }, options2);
	const until2 = Date.now() + 10_000;
	while (!resolveAgent && Date.now() < until2) await new Promise((resolve) => setTimeout(resolve, 10));
	const blockedTest = await callDelegateTool({ action: "test", run: "slow" }, options2);
	assert.equal(blockedTest.isError, true);
	assert.match(resultText(blockedTest), /agent is writing/i);
	resolveAgent!({ ok: true, text: "done", slot: "work-1", harness: "opencode", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [] });
	await runningAgent;
});

test("manos: activating /manos and approving in /pruebas warn that an approved script can run edited code", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node -e 0" } }));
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
		send: () => ({ cancel: () => {}, done: new Promise(() => {}) }) as PodaOrchestratorCall,
	};
	const deps = { agents, orchestrator, info: {} as PodaConversationDeps["info"], workingDir: dir, branch: null, isSecret: () => false, guardOk: () => true } as PodaConversationDeps;
	const conv = new PodaConversation(host, deps);
	state = conv.initialChat();
	const type = async (text: string): Promise<void> => {
		for (const char of text) conv.press(char, { name: char.toLowerCase() });
		conv.press("\r", { name: "return" });
		await new Promise((resolve) => setImmediate(resolve));
	};
	await type("/manos si");
	assert.match(state.entries.at(-1)!.text, /script aprobado.*código.*orquestador/i);
	await type("/manos siempre");
	assert.match(state.entries.at(-1)!.text, /script aprobado.*código.*orquestador/i);
	await type("/pruebas");
	conv.press("\r", { name: "return" });
	await new Promise((resolve) => setImmediate(resolve));
	assert.match(state.entries.at(-1)!.text, /Prueba aprobada[\s\S]*script aprobado.*código.*orquestador/i);
	assert.equal(isScriptApproved(dir, "test", home), true);
});
