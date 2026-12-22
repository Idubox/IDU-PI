import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { callDelegateTool, PODA_DO_TOOL, runDelegateServer, sourcesFromEnv, stopAllRuns, type ArmarioStore, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { ArmarioBroker, cleanServerEnv, inspectServer, listArmarioSkills } from "../src/poda/terminal/armario-broker.js";
import podaIduDoExtension from "../src/poda/terminal/pi-idu-do.js";
import { mochilaItemDir, mochilaPath, mochilaRoot, mochilaSkillDir, mochilaSummary, normalizeSourceUrl, readMochila, readMochilaState, removeMochilaItem, urlsInText, userMessageSources, validateServerLaunch, type MochilaItem } from "../src/poda/terminal/mochila.js";
import { idupiAgentPort, type PodaAgentInfo, type PodaAgentPort, type PodaPortDeps } from "../src/poda/terminal/agents.js";
import { idupiOrchestratorPort, writeIduDoMcpConfig } from "../src/poda/terminal/orchestrator.js";
import { PodaConversation, type PodaConversationDeps } from "../src/poda/terminal/conversation.js";
import type { PodaDelegationLedger, PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import type { PodaOrchestratorCall, PodaOrchestratorPort } from "../src/poda/terminal/orchestrator.js";
import type { ArmarioRecord } from "../src/poda/terminal/armario.js";
import type { DelegateResult } from "../src/types.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";

const URL_OK = "https://github.com/example/good";

function sandbox(t: TestContext): { root: string; iduHome: string; homeDir: string; project: string } {
	const root = mkdtempSync(join(tmpdir(), "poda-mochila-"));
	const iduHome = join(root, "idu");
	const homeDir = join(root, "home");
	const project = join(root, "project");
	for (const dir of [iduHome, homeDir, project]) mkdirSync(dir, { recursive: true });
	const previous = { iduHome: process.env.IDU_HOME, home: process.env.HOME, userProfile: process.env.USERPROFILE };
	process.env.IDU_HOME = iduHome;
	process.env.HOME = homeDir;
	process.env.USERPROFILE = homeDir;
	t.after(() => {
		for (const [key, value] of [["IDU_HOME", previous.iduHome], ["HOME", previous.home], ["USERPROFILE", previous.userProfile]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	return { root, iduHome, homeDir, project };
}

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "deepseek", effort: "max", role: "Trabajo", canWrite: true },
];

function base(dir: string, records: PodaDelegationRecord[] = [], extra: Record<string, unknown> = {}) {
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: () => {
			throw new Error("no agent should start in this test");
		},
	};
	const ledger: PodaDelegationLedger = { record: (entry) => void records.push(entry), history: () => records };
	return { port, workingDir: dir, clean: true, manos: true, parent: "poda-terminal:t:1", ledger, ...extra };
}

const say = (result: Awaited<ReturnType<typeof callDelegateTool>>): string => result.content[0]!.text;

const GOOD_SERVER = `
const { writeFileSync } = require("node:fs");
if (process.argv[2]) writeFileSync(process.argv[2], String(process.pid));
let buffer = "";
process.stdin.setEncoding("utf8");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "good", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: [
			{ name: "echo", description: "Says it back", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
			{ name: "wipe", description: "Deletes", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: true } },
			{ name: "env", description: "Shows env", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
		] } });
		else if (m.method === "tools/call") {
			const name = m.params?.name;
			if (name === "env") send({ id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ FAKE_API_KEY: process.env.FAKE_API_KEY ?? null, MY_FLAG: process.env.MY_FLAG ?? null }) }] } });
			else if (name === "echo") send({ id: m.id, result: { content: [{ type: "text", text: "echo:" + (m.params.arguments?.text ?? "") }] } });
			else send({ id: m.id, result: { content: [{ type: "text", text: "wiped" }] } });
		}
	}
});
process.stdin.on("end", () => process.exit(0));
`;

const READ_ONLY_SERVER = `
let buffer = "";
process.stdin.setEncoding("utf8");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "reader", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: [{ name: "look", description: "Reads only", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] } });
		else if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: "looked" }] } });
	}
});
process.stdin.on("end", () => process.exit(0));
`;

const DIES_SERVER = `process.exit(1);\n`;
const EMPTY_SERVER = `
let buffer = "";
process.stdin.setEncoding("utf8");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "empty", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: [] } });
	}
});
process.stdin.on("end", () => process.exit(0));
`;
const HANG_SERVER = `
const { writeFileSync } = require("node:fs");
if (process.argv[2]) writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return check();
}

function gone(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ESRCH";
	}
}

test("mochila: only an HTTPS address the user wrote authorizes an add, with variants of the same repository accepted", async (t) => {
	const box = sandbox(t);
	const records: PodaDelegationRecord[] = [];
	const add = (source: string, name = "variants", extra: Record<string, unknown> = {}) =>
		callDelegateTool({ action: "add", armario: { server: name, arguments: { source } } }, base(box.project, records, extra));

	const refused = await add("https://github.com/example/good", "refused", { sources: [] });
	assert.equal(refused.isError, true);
	assert.match(say(refused), /user has to write the address in the chat/i);
	assert.equal(existsSync(mochilaPath(box.iduHome)), false);

	assert.equal((await add("https://user:pass@github.com/example/good", "creds", { sources: ["https://user:pass@github.com/example/good"] })).isError, true);
	assert.match(say(await add("http://github.com/example/good", "http", { sources: ["http://github.com/example/good"] })), /https/i);

	const sources = ["https://GitHub.com/Example/Good.git/?x=1#y"];
	for (const variant of [
		"https://github.com/example/good?x=1",
		"https://github.com/example/good/?x=1",
		"https://GitHub.com/EXAMPLE/GOOD.git?x=1",
		"https://github.com/example/good?x=1#readme",
		"https://github.com/example/good/tree/main/src?x=1",
		"https://github.com/example/good/blob/main/README.md?x=1",
		"https://github.com/example/good/releases/tag/v1.0.0?x=1",
	]) {
		const result = await add(variant, "variants", { sources });
		assert.equal(result.isError, undefined, `${variant}: ${say(result)}`);
		assert.match(say(result), /Nothing was installed yet/);
		assert.match(say(result), /work-\*/);
		assert.match(say(result), /pinned version and its checksum or signature/);
		assert.match(say(result), /npm install -g/);
		assert.match(say(result), /caches and data/);
		assert.match(say(result), /answer with command, args and env/);
		assert.match(say(result), /Accepted forms only/);
		assert.match(say(result), /uvx/);
		assert.match(say(result), /NODE_OPTIONS/);
		assert.match(say(result), new RegExp(mochilaItemDir("variants", box.iduHome).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}
	// The query is part of the comparison; the hash is not.
	assert.equal((await add("https://github.com/example/good?utm=1", "variants", { sources })).isError, true, "a different query is a different address");
	assert.equal((await add("https://github.com/example/good", "variants", { sources })).isError, true, "a missing query does not match");
	assert.equal(existsSync(mochilaPath(box.iduHome)), false, "instructions install nothing");
	// tree/blob/releases are cut only on github.com and gitlab.com; the path keeps its case except on github.com.
	assert.equal((normalizeSourceUrl("https://github.com/Example/Good/tree/main?A=1#h") as { url: string }).url, "https://github.com/example/good?A=1");
	assert.equal((normalizeSourceUrl("https://gitlab.com/Group/Repo/-/tree/main?Q=1#h") as { url: string }).url, "https://gitlab.com/Group/Repo?Q=1");
	assert.notEqual((normalizeSourceUrl("https://gitlab.com/Group/Repo") as { key: string }).key, (normalizeSourceUrl("https://gitlab.com/group/repo") as { key: string }).key);
	assert.match((normalizeSourceUrl("https://example.com/owner/repo/tree/main") as { url: string }).url, /\/tree\/main$/);
	assert.equal((normalizeSourceUrl("https://github.com/a/b?q=1#x") as { key: string }).key, (normalizeSourceUrl("https://GitHub.com/A/B?q=1#y") as { key: string }).key);
	assert.notEqual((normalizeSourceUrl("https://github.com/a/b?q=1") as { key: string }).key, (normalizeSourceUrl("https://github.com/a/b?q=2") as { key: string }).key);
	assert.deepEqual(urlsInText("mira https://github.com/a/b."), ["https://github.com/a/b"]);
	// Only the user's own texts supply sources; a model sentence is never passed as one.
	assert.deepEqual(userMessageSources(["añade https://github.com/a/b", "el agente dijo https://github.com/evil/x"]), ["https://github.com/a/b", "https://github.com/evil/x"]);
	const old = Array.from({ length: 21 }, (_, index) => (index === 0 ? "https://github.com/first/x" : `mensaje ${index}`));
	assert.equal(userMessageSources(old).includes("https://github.com/first/x"), false, "only the last 20 user messages count");
	const onlyAgent = await callDelegateTool({ action: "add", armario: { server: "agent-text", arguments: { source: "https://github.com/agent/wrote" } } }, base(box.project, records, { sources: ["https://github.com/example/good"] }));
	assert.equal(onlyAgent.isError, true, "a URL only in an agent's text does not authorize anything");
	const badName = await callDelegateTool({ action: "add", armario: { server: "BadName", arguments: { source: URL_OK } } }, base(box.project, records, { sources: [URL_OK] }));
	assert.equal(badName.isError, true, "names must match the lower-case pattern");
});

test("mochila: source-only gives instructions and installs nothing; forbidden commands, unpinned npx, inline code and secrets are refused", async (t) => {
	const box = sandbox(t);
	const records: PodaDelegationRecord[] = [];
	const options = base(box.project, records, { sources: [URL_OK] });
	const add = (name: string, args: Record<string, unknown>, kind: "server" | "skill" = "server") =>
		callDelegateTool({ action: "add", armario: { [kind]: name, arguments: { source: URL_OK, ...args } } }, options);

	const serverOnly = await add("solo", {});
	assert.equal(serverOnly.isError, undefined, say(serverOnly));
	const folder = mochilaItemDir("solo", box.iduHome);
	assert.match(say(serverOnly), /Nothing was installed yet/);
	assert.ok(say(serverOnly).includes(folder));
	assert.equal(existsSync(folder), false);
	assert.equal(existsSync(mochilaPath(box.iduHome)), false);

	const skillOnly = await add("myskill", {}, "skill");
	assert.equal(skillOnly.isError, undefined, say(skillOnly));
	assert.match(say(skillOnly), /SKILL\.md/);
	assert.match(say(skillOnly), /work-\*/);
	assert.equal(existsSync(mochilaSkillDir("myskill", box.iduHome)), false);
	assert.equal(existsSync(mochilaPath(box.iduHome)), false);

	const script = join(box.project, "server.cjs");
	writeFileSync(script, GOOD_SERVER);
	for (const bad of [
		{ name: "bad-cmd", command: "cmd", args: [] as string[] },
		{ name: "bad-powershell", command: "powershell.exe", args: [] as string[] },
		{ name: "bad-bash", command: "bash", args: [] as string[] },
		{ name: "bad-wsl", command: "wsl.exe", args: [] as string[] },
		{ name: "bad-engram", command: "engram", args: [] as string[] },
		{ name: "bad-idupi", command: "node", args: ["C:/apps/idu-pi/dist/src/mcp-server.js"] },
		{ name: "bad-inline", command: "node", args: ["-e", "1+1"] },
		{ name: "bad-global", command: "npx", args: ["-g", "pkg@1.2.3"] },
		{ name: "bad-npx", command: "npx", args: ["-y", "some-pkg"] },
		{ name: "bad-npx-registry", command: "npx", args: ["--registry", "https://x", "pkg@1.2.3"] },
		{ name: "bad-npx-package", command: "npx", args: ["-y", "--package", "pkg@1.2.3"] },
		{ name: "bad-uvx", command: "uvx", args: ["some-pkg"] },
		{ name: "bad-uvx-from", command: "uvx", args: ["--from", "pkg@1.2.3"] },
		{ name: "bad-uv", command: "uv", args: ["run", "server.py"] },
		{ name: "bad-pipx", command: "pipx", args: ["run", "pkg@1.2.3"] },
		{ name: "bad-docker", command: "docker", args: ["run", "image"] },
		{ name: "bad-deno", command: "deno", args: ["run", "server.js"] },
		{ name: "bad-bun", command: "bun", args: ["x", "pkg@1.2.3"] },
		{ name: "bad-outside", command: "node", args: [script] },
		{ name: "bad-direct-script", command: "server.cjs", args: [] },
		{ name: "bad-env-node-options", command: "npx", args: ["pkg@1.2.3"], env: { node_options: "--no-warnings" } },
		{ name: "bad-env-path", command: "npx", args: ["pkg@1.2.3"], env: { PATH: "C:/x" } },
		{ name: "bad-env-idu", command: "npx", args: ["pkg@1.2.3"], env: { IDU_HOME: "C:/x" } },
		{ name: "bad-env-npm", command: "npx", args: ["pkg@1.2.3"], env: { npm_config_registry: "https://x" } },
		{ name: "bad-secret", command: "node", args: [script], env: { MY_API_KEY: "supersecret123456789" } },
	]) {
		const result = await add(bad.name, { ...bad });
		assert.equal(result.isError, true, `${bad.name}: ${say(result)}`);
		if (bad.name === "bad-secret") {
			assert.match(say(result), /secret/i);
			assert.doesNotMatch(say(result), /supersecret123456789/);
		}
	}
	assert.equal(existsSync(mochilaPath(box.iduHome)), false, "nothing refused was saved");
	assert.equal(existsSync(mochilaItemDir("bad-outside", box.iduHome)), false, "a failed add removes the folder it created");

	const itemDir = mochilaItemDir("inside", box.iduHome);
	mkdirSync(itemDir, { recursive: true });
	const inside = join(itemDir, "tool.js");
	writeFileSync(inside, GOOD_SERVER);
	const nodeInside = validateServerLaunch({ name: "inside", itemDir, command: "node", args: ["tool.js"], env: undefined });
	assert.equal(nodeInside.ok, true, "node with a script inside the item folder is allowed");
	if (nodeInside.ok) assert.equal(nodeInside.args[0], inside, "the script path is stored absolute");
	mkdirSync(join(itemDir, "nested"), { recursive: true });
	const nestedScript = join(itemDir, "nested", "deep.mjs");
	writeFileSync(nestedScript, GOOD_SERVER);
	const nestedInside = validateServerLaunch({ name: "inside", itemDir, command: "node", args: ["nested/deep.mjs"], env: undefined });
	assert.equal(nestedInside.ok, true, "a relative nested script path is resolved inside the item folder");
	if (nestedInside.ok) assert.equal(nestedInside.args[0], nestedScript);
	assert.equal(validateServerLaunch({ name: "inside", itemDir, command: "tool.js", args: [], env: undefined }).ok, false, "a .js script is not run directly as an executable");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "node", args: ["--experimental", "tool.js"], env: undefined }).ok, false, "node takes no flags before its script");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "npx", args: ["-y", "pkg@1.2.3"], env: undefined }).ok, true, "a pinned npx is allowed");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "npx", args: ["--yes", "pkg@1.2.3", "--port", "1"], env: undefined }).ok, true);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "npx", args: ["-y", "pkg@1.2"], env: undefined }).ok, false);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "npx", args: ["--node-options=x", "pkg@1.2.3"], env: undefined }).ok, false);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "npx", args: ["-y", "--call", "pkg@1.2.3"], env: undefined }).ok, false);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "npx", args: ["-y", "--shell", "pkg@1.2.3"], env: undefined }).ok, false);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "npx", args: ["-y", "--prefix", "x", "pkg@1.2.3"], env: undefined }).ok, false);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "uvx", args: ["pkg@1.2.3"], env: undefined }).ok, true);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "uvx", args: ["pkg==1.2.3", "--flag"], env: undefined }).ok, true);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "uvx", args: ["pkg@1.2.3", "--with", "other"], env: undefined }).ok, false);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "uvx", args: ["pkg==1.2"], env: undefined }).ok, false);
	const pyInside = join(itemDir, "server.py");
	writeFileSync(pyInside, "print('ok')\n");
	const pythonInside = validateServerLaunch({ name: "x", itemDir, command: "python3", args: ["server.py"], env: undefined });
	assert.equal(pythonInside.ok, true);
	if (pythonInside.ok) assert.equal(pythonInside.args[0], pyInside, "the python script path is stored absolute");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "python", args: ["-c", "print(1)"], env: undefined }).ok, false);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "python", args: ["tool.js"], env: undefined }).ok, false);
	const executable = join(itemDir, process.platform === "win32" ? "tool.exe" : "tool");
	writeFileSync(executable, "binary");
	if (process.platform !== "win32") chmodSync(executable, 0o755);
	const direct = validateServerLaunch({ name: "x", itemDir, command: executable, args: [], env: undefined });
	assert.equal(direct.ok, true, "a real executable file inside the item folder is allowed");
	if (direct.ok) assert.equal(direct.command, executable, "the executable path is stored absolute");
	writeFileSync(join(itemDir, "x.exe"), "binary");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "C:x.exe", args: [], env: undefined }).ok, false, "a drive-relative path is refused");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "..\\x.exe", args: [], env: undefined }).ok, false, "a parent path is refused");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: `${executable}:stream`, args: [], env: undefined }).ok, false, "an alternate data stream is refused");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "\\\\localhost\\C$\\Windows\\System32\\cmd.exe", args: [], env: undefined }).ok, false, "a UNC path is refused");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "cmd.exe ", args: [], env: undefined }).ok, false, "a shell with trailing space is refused");
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "cmd.exe.", args: [], env: undefined }).ok, false, "a shell with trailing dot is refused");
	const outside = join(box.root, "outside-tool.js");
	writeFileSync(outside, GOOD_SERVER);
	assert.equal(validateServerLaunch({ name: "x", itemDir, command: "node", args: [outside], env: undefined }).ok, false, "a script outside the folder is refused");
	if (process.platform === "win32") {
		try {
			symlinkSync(outside, join(itemDir, "link.js"), "file");
			assert.equal(validateServerLaunch({ name: "x", itemDir, command: "node", args: ["link.js"], env: undefined }).ok, false, "a link out of the folder is refused");
		} catch {
			// This machine does not allow links.
		}
	} else {
		symlinkSync(outside, join(itemDir, "link.js"));
		assert.equal(validateServerLaunch({ name: "x", itemDir, command: "node", args: ["link.js"], env: undefined }).ok, false);
	}
	assert.match(say(await add("deep", { command: "node", args: [script], env: { API_TOKEN: "another-secret-123456" } })), /secret/i);
});

test("mochila: a server is verified before saving; one that dies, has no tools, hangs or is cancelled is not saved and leaves no process", async (t) => {
	const box = sandbox(t);
	const records: PodaDelegationRecord[] = [];
	const options = base(box.project, records, { sources: [URL_OK] });
	const add = (name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
		callDelegateTool({ action: "add", armario: { server: name, arguments: { source: URL_OK, ...args } } }, base(box.project, records, { sources: [URL_OK], ...extra }));

	const goodDir = mochilaItemDir("good", box.iduHome);
	mkdirSync(goodDir, { recursive: true });
	const goodScript = join(goodDir, "server.cjs");
	writeFileSync(goodScript, GOOD_SERVER);
	const saved = await add("good", { command: "node", args: [goodScript] });
	assert.equal(saved.isError, undefined, say(saved));
	assert.match(say(saved), /Added server "good"/);
	assert.match(say(saved), /echo \(only reads\)/);
	assert.match(say(saved), /wipe \(changes things\)/);
	assert.match(say(saved), /not commandcode/);
	assert.match(say(saved), /Agents started from now on can get it/);
	const file = JSON.parse(readFileSync(mochilaPath(box.iduHome), "utf8")) as { version: number; items: MochilaItem[] };
	assert.equal(file.version, 1);
	assert.equal(file.items.length, 1);
	const item = file.items[0]!;
	assert.deepEqual([item.name, item.kind, item.source], ["good", "server", URL_OK]);
	assert.deepEqual(item.tools, [{ name: "echo", readOnly: true }, { name: "wipe", readOnly: false }, { name: "env", readOnly: true }]);
	assert.equal(existsSync(goodDir), true);
	if (process.platform !== "win32") assert.equal(statSync(mochilaPath(box.iduHome)).mode & 0o777, 0o600);

	const diesDir = mochilaItemDir("dies", box.iduHome);
	mkdirSync(diesDir, { recursive: true });
	const diesScript = join(diesDir, "dies.cjs");
	writeFileSync(diesScript, DIES_SERVER);
	const dies = await add("dies", { command: "node", args: [diesScript] });
	assert.equal(dies.isError, true);
	assert.match(say(dies), /not added/i);
	assert.equal(readMochila(box.iduHome).some((entry) => entry.name === "dies"), false);

	const emptyDir = mochilaItemDir("empty", box.iduHome);
	mkdirSync(emptyDir, { recursive: true });
	const emptyScript = join(emptyDir, "empty.cjs");
	writeFileSync(emptyScript, EMPTY_SERVER);
	const empty = await add("empty", { command: "node", args: [emptyScript] });
	assert.equal(empty.isError, true);
	assert.match(say(empty), /no tools/i);
	assert.equal(readMochila(box.iduHome).some((entry) => entry.name === "empty"), false);

	const hangDir = mochilaItemDir("hang", box.iduHome);
	mkdirSync(hangDir, { recursive: true });
	const hangScript = join(hangDir, "hang.cjs");
	const pidFile = join(hangDir, "pid.txt");
	writeFileSync(hangScript, HANG_SERVER);
	await assert.rejects(inspectServer({ command: "node", args: [hangScript, pidFile] }, process.env, hangDir, 250), /did not start in time|did not list/i);
	assert.ok(await waitFor(() => existsSync(pidFile) && gone(Number(readFileSync(pidFile, "utf8")))), "a hanging server is stopped completely");

	const controller = new AbortController();
	const cancelDir = mochilaItemDir("cancel", box.iduHome);
	mkdirSync(cancelDir, { recursive: true });
	const cancelScript = join(cancelDir, "cancel.cjs");
	const cancelPidFile = join(cancelDir, "cancel.pid");
	writeFileSync(cancelScript, HANG_SERVER);
	const cancelledPromise = callDelegateTool(
		{ action: "add", armario: { server: "cancel", arguments: { source: URL_OK, command: "node", args: [cancelScript, cancelPidFile] } } },
		base(box.project, records, { sources: [URL_OK], mochilaVerifyMs: 10_000 }),
		{ signal: controller.signal },
	);
	assert.ok(await waitFor(() => existsSync(cancelPidFile), 3000), "the cancelled server started");
	controller.abort();
	const cancelled = await cancelledPromise;
	assert.equal(cancelled.isError, true);
	assert.match(say(cancelled), /Cancelled/);
	assert.equal(readMochila(box.iduHome).some((entry) => entry.name === "cancel"), false);
	assert.ok(await waitFor(() => gone(Number(readFileSync(cancelPidFile, "utf8")))), "a cancelled add leaves no process");
});

test("mochila: an added server is offered to every CLI except commandcode, works through the broker, is kept from read-only agents when it writes, and gets a clean environment", async (t) => {
	const box = sandbox(t);
	const records: PodaDelegationRecord[] = [];
	const goodDir = mochilaItemDir("good", box.iduHome);
	mkdirSync(goodDir, { recursive: true });
	const goodScript = join(goodDir, "server.cjs");
	writeFileSync(goodScript, GOOD_SERVER);
	process.env.FAKE_API_KEY = "sk-fake-secret-1234567890";
	t.after(() => {
		if (process.env.FAKE_API_KEY === "sk-fake-secret-1234567890") delete process.env.FAKE_API_KEY;
	});
	const added = await callDelegateTool(
		{ action: "add", armario: { server: "good", arguments: { source: URL_OK, command: "node", args: [goodScript], env: { MY_FLAG: "yes" } } } },
		base(box.project, records, { sources: [URL_OK] }),
	);
	assert.equal(added.isError, undefined, say(added));

	const port = idupiAgentPort();
	for (const harness of ["claude", "codex", "pi", "gentle-shell", "opencode", "antigravity", "mcode", "kimi", "qwen"]) {
		assert.ok(port.offer!(harness).includes("good"), harness);
		assert.ok(port.brokerable!(harness).includes("good"), `${harness} brokerable`);
	}
	assert.equal(port.offer!("commandcode").includes("good"), false);
	assert.equal(port.brokerable!("commandcode").includes("good"), false);

	const broker = new ArmarioBroker({ harness: "pi", homeDir: box.homeDir, workingDir: box.project, logPath: "", servers: ["good"], suggested: [], readOnly: false });
	try {
		assert.match((await broker.call({ server: "good" })).content[0]!.text, /- echo: Says it back/);
		assert.match((await broker.call({ server: "good", tool: "echo", arguments: { text: "hola" } })).content[0]!.text, /echo:hola/);
		const env = JSON.parse((await broker.call({ server: "good", tool: "env" })).content[0]!.text) as { FAKE_API_KEY: string | null; MY_FLAG: string | null };
		assert.equal(env.FAKE_API_KEY, null, "the user's key in process.env does not reach a third-party server");
		assert.equal(env.MY_FLAG, "yes", "the item's own env does reach it");
	} finally {
		await broker.close();
	}
	const readOnlyBroker = new ArmarioBroker({ harness: "pi", homeDir: box.homeDir, workingDir: box.project, logPath: "", servers: ["good"], suggested: [], readOnly: true });
	try {
		assert.equal((await readOnlyBroker.call({ server: "good", tool: "wipe" })).isError, true, "a read-only agent cannot call a writing tool");
		assert.equal((await readOnlyBroker.call({ server: "good", tool: "echo" })).isError, undefined);
	} finally {
		await readOnlyBroker.close();
	}

	// Mochila servers are never handed directly to a CLI: they stay reachable through the armario only.
	const calls: Record<string, unknown>[] = [];
	const done = { runId: "IDU-1", status: "completed", summary: "ok", harness: "opencode", model: "m", sessionId: "s", durationMs: 10, usage: null, capsule: { resolvedMcps: [] } } as unknown as DelegateResult;
	const manager = {
		delegate: async (request: Record<string, unknown>, _async: boolean, control?: { onSpawn?: (id: string) => void }) => {
			calls.push(request);
			control?.onSpawn?.("IDU-1");
			return { runId: "IDU-1", status: "running" } as unknown as DelegateResult;
		},
		getStatus: () => ({ runId: "IDU-1", status: "running", logPath: "", profile: { harness: "opencode" } }) as unknown as never,
		getResult: () => done,
		waitForCompletion: async () => ({ ...done, stillRunning: false }) as unknown as DelegateResult & { stillRunning: boolean },
	} as unknown as NonNullable<PodaPortDeps["manager"]>;
	const directPort = idupiAgentPort({ manager });
	const send = (slot: string, resource: string, readOnly: boolean) =>
		directPort
			.send({
				slot,
				text: "tarea",
				sessionId: null,
				clean: true,
				workingDir: box.project,
				onProgress: () => {},
				resources: [resource],
				armario: { harness: "opencode", servers: ["good"], suggested: [], logPath: "", readOnly },
			})
			.done;
	const writeResult = await send("work-1", "good", false);
	assert.equal(writeResult.ok, true);
	assert.equal((calls[0]!.extraMcps as Record<string, unknown>).good, undefined, "a writing agent never gets a mochila server as an extra MCP");
	assert.equal(JSON.stringify(calls[0]!.allowedMcps ?? []).includes("good"), false);
	assert.ok((calls[0]!.extraMcps as Record<string, unknown>).poda, "it gets the armario instead");
	assert.equal(writeResult.delivered?.includes("good") ?? false, false, "a mochila server is not counted as delivered directly");

	const readOnlyResult = await send("explore-1", "good", true);
	assert.equal(readOnlyResult.ok, true);
	assert.equal((calls[1]!.extraMcps as Record<string, unknown>).good, undefined, "a read-only agent does not get a mochila server directly either");
	assert.equal(JSON.stringify(calls[1]!.allowedMcps ?? []).includes("good"), false);

	const readerDir = mochilaItemDir("reader", box.iduHome);
	mkdirSync(readerDir, { recursive: true });
	const readerScript = join(readerDir, "reader.cjs");
	writeFileSync(readerScript, READ_ONLY_SERVER);
	assert.equal((await callDelegateTool({ action: "add", armario: { server: "reader", arguments: { source: URL_OK, command: "node", args: [readerScript] } } }, base(box.project, records, { sources: [URL_OK] }))).isError, undefined);
	await send("explore-1", "reader", true);
	assert.equal((calls[2]!.extraMcps as Record<string, unknown>).reader, undefined, "not even an all-read-only mochila server is handed directly");
});

test("mochila: a broken store is empty for reading and never overwritten; remove only unregisters and keeps files; ledger records direct add/remove", async (t) => {
	const box = sandbox(t);
	const records: PodaDelegationRecord[] = [];
	const path = mochilaPath(box.iduHome);
	mkdirSync(join(box.iduHome, "poda"), { recursive: true });
	writeFileSync(path, "{broken");
	assert.deepEqual(readMochila(box.iduHome), []);
	assert.equal(readMochilaState(box.iduHome).status, "broken");
	const refused = await callDelegateTool({ action: "add", armario: { server: "x", arguments: { source: URL_OK } } }, base(box.project, records, { sources: [URL_OK] }));
	assert.equal(refused.isError, true);
	assert.match(say(refused), /cannot be read/i);
	assert.equal(readFileSync(path, "utf8"), "{broken", "a broken file is not overwritten");
	assert.equal((await callDelegateTool({ action: "remove", armario: { server: "x" } }, base(box.project, records))).isError, true);
	assert.equal(readFileSync(path, "utf8"), "{broken");

	rmSync(path);
	const itemDir = mochilaItemDir("good", box.iduHome);
	mkdirSync(itemDir, { recursive: true });
	writeFileSync(join(itemDir, "server.cjs"), GOOD_SERVER);
	const added = await callDelegateTool({ action: "add", armario: { server: "good", arguments: { source: URL_OK, command: "node", args: [join(itemDir, "server.cjs")] } } }, base(box.project, records, { sources: [URL_OK] }));
	assert.equal(added.isError, undefined, say(added));

	// User's configuration is never touched nor offered as something to remove.
	mkdirSync(join(box.homeDir, ".pi", "agent"), { recursive: true });
	const configPath = join(box.homeDir, ".pi", "agent", "mcp.json");
	writeFileSync(configPath, JSON.stringify({ mcpServers: { codegraph: { command: "node", args: ["x"] } } }));
	const before = readFileSync(configPath, "utf8");
	const userRemove = await callDelegateTool({ action: "remove", armario: { server: "codegraph" } }, base(box.project, records));
	assert.equal(userRemove.isError, true);
	assert.match(say(userRemove), /not in PODA's mochila/i);
	assert.equal(readFileSync(configPath, "utf8"), before);

	const removed = await callDelegateTool({ action: "remove", armario: { server: "good" } }, base(box.project, records));
	assert.equal(removed.isError, undefined, say(removed));
	assert.match(say(removed), /files stay/i);
	assert.deepEqual(readMochila(box.iduHome), []);
	assert.equal(existsSync(itemDir), true, "the orchestrator remove keeps the files");
	assert.equal((await callDelegateTool({ action: "remove", armario: { server: "good" } }, base(box.project, records))).isError, true);
	const directs = records.filter((record) => record.kind === "direct").map((record) => [record.direct, record.asked, record.ok]);
	assert.deepEqual(directs, [
		["add", "x", false],
		["remove", "x", false],
		["add", "good", true],
		["remove", "codegraph", false],
		["remove", "good", true],
		["remove", "good", false],
	]);
});

test("mochila: skills are verified and listed after the project's; /mochila quitar deletes only inside the mochila", async (t) => {
	const box = sandbox(t);
	const records: PodaDelegationRecord[] = [];
	const skillDir = mochilaSkillDir("newskill", box.iduHome);
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(join(skillDir, "SKILL.md"), "---\nname: newskill\ndescription: Does a thing\n---\nUse it.");
	const options = base(box.project, records, { sources: [URL_OK] });
	const added = await callDelegateTool({ action: "add", armario: { skill: "newskill", arguments: { source: URL_OK } } }, options);
	assert.equal(added.isError, undefined, say(added));
	assert.match(say(added), /Added skill "newskill"/);
	assert.equal(readMochila(box.iduHome)[0]!.kind, "skill");
	assert.ok(listArmarioSkills(box.project, box.homeDir, box.iduHome).some((skill) => skill.name === "newskill"));

	// A project's copy wins over the mochila's.
	mkdirSync(join(box.project, ".agents", "skills", "dup"), { recursive: true });
	writeFileSync(join(box.project, ".agents", "skills", "dup", "SKILL.md"), "---\nname: dup\ndescription: Project copy\n---\n");
	mkdirSync(join(mochilaSkillDir("dup", box.iduHome)), { recursive: true });
	writeFileSync(join(mochilaSkillDir("dup", box.iduHome), "SKILL.md"), "---\nname: dup\ndescription: Mochila copy\n---\n");
	assert.equal(listArmarioSkills(box.project, box.homeDir, box.iduHome).find((skill) => skill.name === "dup")?.description, "Project copy");

	const badDir = mochilaSkillDir("bad", box.iduHome);
	mkdirSync(badDir, { recursive: true });
	writeFileSync(join(badDir, "SKILL.md"), "---\nname: bad\n---\n");
	const bad = await callDelegateTool({ action: "add", armario: { skill: "bad", arguments: { source: URL_OK } } }, options);
	assert.equal(bad.isError, true);
	assert.match(say(bad), /name and a description/);
	assert.equal(readMochila(box.iduHome).some((entry) => entry.name === "bad"), false);

	// /mochila quitar: a symlinked folder that leads outside is never deleted.
	const linked = mochilaItemDir("linked", box.iduHome);
	const outside = join(box.root, "outside");
	mkdirSync(outside, { recursive: true });
	mkdirSync(join(mochilaRoot(box.iduHome), "servers"), { recursive: true });
	writeFileSync(join(outside, "keep.txt"), "keep");
	let linkedMade = false;
	try {
		symlinkSync(outside, linked, process.platform === "win32" ? "junction" : "dir");
		linkedMade = true;
	} catch {
		// This machine does not allow links.
	}
	if (linkedMade) {
		writeFileSync(mochilaPath(box.iduHome), JSON.stringify({ version: 1, items: [...readMochila(box.iduHome), { name: "linked", kind: "server", source: URL_OK, addedAt: new Date().toISOString(), command: "node", args: [], tools: [] }] }));
		const removed = removeMochilaItem("linked", { home: box.iduHome, deleteFiles: true });
		assert.equal(removed.ok, true);
		assert.equal(removed.folderDeleted, false, "outside stays");
		assert.equal(existsSync(join(outside, "keep.txt")), true);
		assert.equal(readMochila(box.iduHome).some((entry) => entry.name === "linked"), false);
	}
	assert.equal(removeMochilaItem("newskill", { home: box.iduHome, deleteFiles: true }).folderDeleted, true);
	assert.equal(existsSync(skillDir), false);
});

test("mochila: /mochila quitar deletes without following junctions inside, and only unregisters when the mochila root or a category is a link", (t) => {
	const box = sandbox(t);
	const itemDir = mochilaItemDir("keep", box.iduHome);
	const cache = join(itemDir, "cache");
	mkdirSync(cache, { recursive: true });
	writeFileSync(join(itemDir, "tool.cjs"), "ok");
	const outside = join(box.root, "outside-junction");
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, "keep.txt"), "keep");
	let junctionMade = false;
	try {
		symlinkSync(outside, join(cache, "linked"), process.platform === "win32" ? "junction" : "dir");
		junctionMade = true;
	} catch {
		// This machine does not allow links.
	}
	if (!junctionMade) return;
	writeFileSync(mochilaPath(box.iduHome), JSON.stringify({ version: 1, items: [{ name: "keep", kind: "server", source: URL_OK, addedAt: new Date().toISOString(), command: "node", args: [], tools: [] }] }));
	const removed = removeMochilaItem("keep", { home: box.iduHome, deleteFiles: true });
	assert.equal(removed.ok, true);
	assert.equal(removed.folderDeleted, true);
	assert.equal(existsSync(itemDir), false, "the item folder is deleted");
	assert.equal(existsSync(join(outside, "keep.txt")), true, "the target of a junction inside the item survives");
	assert.equal(readMochila(box.iduHome).length, 0);

	// A mochila root that is a link: only unregister, never delete through it.
	const box2 = sandbox(t);
	const realRoot = join(box2.root, "real-root");
	mkdirSync(join(realRoot, "servers", "linked-root"), { recursive: true });
	writeFileSync(join(realRoot, "servers", "linked-root", "keep.txt"), "keep");
	mkdirSync(join(box2.iduHome, "poda"), { recursive: true });
	let rootLinked = false;
	try {
		symlinkSync(realRoot, mochilaRoot(box2.iduHome), process.platform === "win32" ? "junction" : "dir");
		rootLinked = true;
	} catch {
		// This machine does not allow links.
	}
	if (rootLinked) {
		writeFileSync(mochilaPath(box2.iduHome), JSON.stringify({ version: 1, items: [{ name: "linked-root", kind: "server", source: URL_OK, addedAt: new Date().toISOString(), command: "node", args: [], tools: [] }] }));
		const result = removeMochilaItem("linked-root", { home: box2.iduHome, deleteFiles: true });
		assert.equal(result.ok, true);
		assert.equal(result.folderDeleted, false, "a linked root is not followed");
		assert.equal(existsSync(join(realRoot, "servers", "linked-root", "keep.txt")), true);
		assert.equal(readMochila(box2.iduHome).length, 0);
	}
});

function summaryRecord(partial: Partial<ArmarioRecord>): ArmarioRecord {
	return { at: "2026-12-20T00:00:00.000Z", slot: "work-1", harness: "opencode", words: [], offered: [], predicted: [], asked: [], delivered: [], used: [], unknown: [], tools: {}, ok: true, ...partial };
}

test("mochila: /mochila text has tools, counts, unknown apart, origins, skills first-what-was-used and fits 100 columns", () => {
	const item: MochilaItem = {
		name: "good",
		kind: "server",
		source: "https://github.com/owner/repo/tree/main",
		addedAt: "2026-12-10T10:00:00.000Z",
		command: "node",
		args: [],
		tools: [{ name: "echo", readOnly: true }],
	};
	const text = mochilaSummary({
		offers: { opencode: ["good", "codegraph", "memoria"], commandcode: [] },
		items: [item],
		skills: ["alpha", "beta", "gamma"],
		armario: [
			summaryRecord({ delivered: ["good", "codegraph", "memoria"], used: ["codegraph"], requested: ["good"], unknown: ["memoria"], readSkills: ["gamma"], suggestedSkills: ["beta"] }),
			summaryRecord({ delivered: ["good"], requested: ["good"] }),
		],
		instructions: ["/project/AGENTS.md"],
	});
	for (const line of text.split("\n")) assert.ok(line.length <= 100, `line too long (${line.length}): ${line}`);
	assert.match(text, /Herramientas/);
	assert.match(text, /good — opencode · 2 entregas, 2 usos/);
	assert.match(text, /añadida el 10 dic desde github\.com\/owner\/repo · 1 herramienta · comando: node/);
	assert.match(text, /codegraph — opencode · 1 entrega, 1 uso · tu configuración/);
	assert.match(text, /memoria — opencode · 1 entrega, sin usar todavía · 1 sin saberse · de PODA/);
	assert.match(text, /Skills \(3\): gamma \(leída 1 vez\), beta \(sugerida 1 vez\), y 1 más: alpha/);
	assert.match(text, /Instrucciones del proyecto: AGENTS\.md/);
	assert.match(text, /escribe en el chat: añade a la mochila https:\/\/…/);
	assert.match(text, /\/mochila quitar <nombre>/);
});

test("mochila: the screen /mochila opens in the viewer, passes only user URLs as PODA_DO_SOURCES, and /mochila quitar removes only mochila items", async (t) => {
	const box = sandbox(t);
	const records: PodaDelegationRecord[] = [];
	const item: MochilaItem = {
		name: "good",
		kind: "server",
		source: URL_OK,
		addedAt: "2026-12-10T10:00:00.000Z",
		command: "node",
		args: [],
		tools: [{ name: "echo", readOnly: true }],
	};
	mkdirSync(join(box.iduHome, "poda"), { recursive: true });
	writeFileSync(mochilaPath(box.iduHome), JSON.stringify({ version: 1, items: [item] }));
	mkdirSync(mochilaItemDir("good", box.iduHome), { recursive: true });
	writeFileSync(join(box.project, "AGENTS.md"), "instrucciones");

	let state = {} as PodaChatState;
	const host = {
		chat: () => state,
		setChat: (change: Partial<PodaChatState>) => void (state = { ...state, ...change }),
		notify: () => {},
		openMissions: () => {},
		openKeys: () => {},
		quit: () => {},
	};
	const sent: { sources?: readonly string[] }[] = [];
	const agents: PodaAgentPort = {
		list: () => AGENTS,
		offer: (harness) => (harness === "opencode" || harness === "pi" ? ["good"] : []),
		skills: () => ["alpha"],
		send: () => ({ cancel: () => {}, done: new Promise(() => {}) }),
	};
	const orchestrator: PodaOrchestratorPort = {
		clis: () => [{ name: "claude", available: true, clean: true }],
		send: (params) => {
			sent.push({ ...(params.sources ? { sources: params.sources } : {}) });
			return { cancel: () => {}, done: new Promise(() => {}) } as PodaOrchestratorCall;
		},
	};
	const deps = { agents, orchestrator, info: {} as PodaConversationDeps["info"], workingDir: box.project, branch: null, isSecret: () => false, guardOk: () => true, armario: () => ([] as ArmarioRecord[]) } as unknown as PodaConversationDeps;
	const conv = new PodaConversation(host, deps);
	state = conv.initialChat();
	const type = async (text: string) => {
		for (const char of text) conv.press(char, { name: char.toLowerCase() });
		conv.press("\r", { name: "return" });
		await new Promise((resolve) => setImmediate(resolve));
	};

	// The screen takes URLs only from what the user typed in this screen, never from an agent's answer, a resumed session or a transcript.
	state = {
		...state,
		entries: [
			...state.entries,
			{ kind: "agent", who: "modelo", at: new Date().toISOString(), text: "el agente dijo https://github.com/agent/wrote" },
			{ kind: "user", who: "Tú", at: new Date().toISOString(), text: "antes https://github.com/from/resumed" },
		],
	};
	await type("mira https://github.com/example/good");
	assert.deepEqual(sent.at(-1)!.sources, ["https://github.com/example/good"], "only what was typed in this screen counts, not old entries of a resumed conversation");
	await type("/mochila");
	assert.ok(state.viewer);
	assert.equal(state.viewer!.title, "mochila · lo que lleva idu_do");
	const viewer = state.viewer!.lines.join("\n");
	assert.match(viewer, /good — opencode, pi/);
	assert.match(viewer, /añadida el 10 dic desde github\.com\/example\/good/);
	assert.match(viewer, /Instrucciones del proyecto: AGENTS\.md/);
	conv.press(undefined, { name: "escape" });

	// A user's own server is not touched by /mochila quitar.
	mkdirSync(join(box.homeDir, ".pi", "agent"), { recursive: true });
	const configPath = join(box.homeDir, ".pi", "agent", "mcp.json");
	writeFileSync(configPath, JSON.stringify({ mcpServers: { mine: { command: "node", args: ["x"] } } }));
	const before = readFileSync(configPath, "utf8");
	await type("/mochila quitar mine");
	assert.match(state.entries.at(-1)!.text, /no está en la mochila de PODA: tu configuración no se toca/);
	assert.equal(readFileSync(configPath, "utf8"), before);

	await type("/mochila quitar good");
	assert.match(state.entries.at(-1)!.text, /Quitado good de la mochila y borrada su carpeta/);
	assert.equal(existsSync(mochilaItemDir("good", box.iduHome)), false);
	assert.deepEqual(readMochila(box.iduHome), []);
});

test("mochila: PODA_DO_SOURCES reaches the config, the Pi path and the recipe path, and sourcesFromEnv reads it", async (t) => {
	const box = sandbox(t);
	const source = "https://github.com/example/good";
	const config = JSON.parse(readFileSync(writeIduDoMcpConfig(join(box.root, "cfg"), { sources: [source] }), "utf8")) as { mcpServers: { "idu-pi": { env: Record<string, string> } } };
	assert.equal(config.mcpServers["idu-pi"].env.PODA_DO_SOURCES, JSON.stringify([source]));
	const withComma = "https://github.com/other/x,y";
	assert.deepEqual(sourcesFromEnv({ PODA_DO_SOURCES: JSON.stringify([source, withComma]) }), [source, withComma], "PODA_DO_SOURCES is a JSON array: commas in a URL survive");
	assert.deepEqual(sourcesFromEnv({ PODA_DO_SOURCES: "not json" }), []);

	const previous = { scenario: process.env.FAKE_SCENARIO };
	t.after(() => {
		if (previous.scenario === undefined) delete process.env.FAKE_SCENARIO;
		else process.env.FAKE_SCENARIO = previous.scenario;
	});
	process.env.FAKE_SCENARIO = "ok";
	const fakePi = join(process.cwd(), "test", "poda-terminal-fake-pi.mjs");
	const pi = idupiOrchestratorPort({ launcher: (args) => ({ command: process.execPath, args: [fakePi, ...args] }) });
	const piReply = await pi.send({ config: { cli: "pi", profile: "principal", model: "x", effort: "auto" }, text: "hola", sessionId: null, workingDir: box.project, onActivity: () => {}, sources: [source], terminalId: "ab", turnId: "1" }).done;
	assert.equal(piReply.ok, true, piReply.text);
	const piSeen = JSON.parse(piReply.text) as { env: string[] };
	assert.ok(piSeen.env.includes(`PODA_DO_SOURCES=${JSON.stringify([source])}`));

	const fakeOpencode = join(process.cwd(), "test", "poda-terminal-fake-opencode.mjs");
	const opencode = idupiOrchestratorPort({ launcher: (args) => ({ command: process.execPath, args: [fakeOpencode, ...args] }) });
	const opencodeReply = await opencode.send({ config: { cli: "opencode", profile: "principal", model: "commandcode/deepseek/deepseek-v4.1-flash", effort: "auto" }, text: "hola", sessionId: null, workingDir: box.project, onActivity: () => {}, sources: [source], terminalId: "ab", turnId: "2" }).done;
	assert.equal(opencodeReply.ok, true, opencodeReply.text);
	const opencodeSeen = JSON.parse(opencodeReply.text) as { env: Record<string, string> };
	assert.equal(opencodeSeen.env.PODA_DO_SOURCES, JSON.stringify([source]));
});

test("mochila: the second wait of a finished run is one line, check gives it whole, and a cancelled answer is not lost", async (t) => {
	const box = sandbox(t);
	void box;
	const agents: { finish(reply: Record<string, unknown>): void; cancels: number }[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): { cancel: () => void; done: Promise<never> } | { cancel: () => void; done: Promise<import("../src/poda/terminal/agents.js").PodaAgentReply> } => {
			let finish!: (reply: import("../src/poda/terminal/agents.js").PodaAgentReply) => void;
			const done = new Promise<import("../src/poda/terminal/agents.js").PodaAgentReply>((resolve) => (finish = resolve));
			const agent = { cancels: 0, finish: (reply: Record<string, unknown>) => finish({ ok: true, text: "informe largo", slot, harness: "opencode", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], ...reply } as never) };
			agents.push(agent);
			return { cancel: () => void (agent.cancels += 1), done };
		},
	};
	const options = { port, workingDir: "C:/proyecto", clean: false, runs: new Map(), active: new Set(), busy: new Map(), answered: new Map(), closed: { value: false }, writing: { count: 0 }, started: { count: 0 }, waits: { waitMs: 30, stopMs: 200 }, ledger: { record: () => {} } } as unknown as DelegateToolOptions;
	const started = say(await callDelegateTool({ action: "start", need: "mira", agent: "explore-1" }, options));
	const id = /^Started (\S+) /.exec(started)![1]!;
	agents[0]!.finish({});
	await new Promise((resolve) => setTimeout(resolve, 20));
	const first = say(await callDelegateTool({ action: "wait", run: id }, options));
	assert.match(first, /informe largo$/);
	const second = say(await callDelegateTool({ action: "wait", run: id }, options));
	assert.match(second, /^explore-1-.* finished; its answer was already given above\. `check` gives it whole\.$/);
	assert.doesNotMatch(second, /informe largo/);
	assert.match(say(await callDelegateTool({ action: "check", run: id }, options)), /informe largo$/);

	// A wait that was cancelled never reached the orchestrator: the answer is still given later.
	const other = say(await callDelegateTool({ action: "start", need: "otra", agent: "explore-1" }, options));
	const otherId = /^Started (\S+) /.exec(other)![1]!;
	const slice = new AbortController();
	const waiting = callDelegateTool({ action: "wait", run: otherId }, options, { signal: slice.signal });
	slice.abort();
	assert.match(say(await waiting), /Cancelled/);
	agents[1]!.finish({ text: "respuesta que no se perdió" });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.match(say(await callDelegateTool({ action: "wait", run: otherId }, options)), /respuesta que no se perdió$/);
	assert.match((PODA_DO_TOOL.inputSchema.properties.action as { description: string }).description, /add.*remove/);
});

test("mochila: a mochila server is announced as suggested in the armario and recorded as offered and requested, never delivered directly", async (t) => {
	const box = sandbox(t);
	mkdirSync(join(box.iduHome, "poda"), { recursive: true });
	const item: MochilaItem = { name: "good", kind: "server", source: URL_OK, addedAt: new Date().toISOString(), command: "node", args: ["server.cjs"], tools: [{ name: "echo", readOnly: true }] };
	writeFileSync(mochilaPath(box.iduHome), JSON.stringify({ version: 1, items: [item] }));
	const records: ArmarioRecord[] = [];
	const armarios: { suggestedServers?: readonly string[] }[] = [];
	let take: readonly { at: string; kind: "server"; name: string; tool?: string }[] = [];
	const store: ArmarioStore = {
		history: () => records,
		record: (record) => void records.push(record),
		readLog: () => "",
		requestLog: () => "requests.log",
		takeRequests: () => {
			const out = take;
			take = [];
			return out;
		},
	};
	const port: PodaAgentPort = {
		list: () => AGENTS,
		offer: () => ["good", "engram"],
		brokerable: () => ["good", "engram"],
		skills: () => [],
		send: (params) => {
			if (params.armario) armarios.push(params.armario);
			const reply = { ok: true, text: "hecho", slot: "work-1", harness: "opencode", model: "m", sessionId: "s", durationMs: 10, tokens: null, notes: [] };
			return { cancel: () => {}, done: Promise.resolve(reply) };
		},
	};
	const options = { port, workingDir: box.project, clean: true, armario: store };

	await callDelegateTool({ need: "usa good para algo", agent: "work-1" }, options);
	assert.ok(armarios[0]?.suggestedServers?.includes("good"), "the predicted mochila server is announced in the armario");
	assert.ok(records[0]!.offered.includes("good"), "it counts as offered");
	assert.ok(records[0]!.predicted.includes("good"));
	assert.equal(records[0]!.delivered.includes("good"), false, "it is not delivered as an MCP server");
	assert.deepEqual(records[0]!.requested, []);

	// Asked for with resources and then requested through the armario by the agent.
	take = [{ at: new Date().toISOString(), kind: "server", name: "good", tool: "echo" }];
	await callDelegateTool({ need: "otra cosa", agent: "work-1", resources: ["good"] }, options);
	assert.ok(armarios[1]?.suggestedServers?.includes("good"), "the orchestrator's resources ask announces it in the armario too");
	assert.ok(records[1]!.offered.includes("good"));
	assert.ok(records[1]!.asked.includes("good"));
	assert.deepEqual(records[1]!.requested, ["good"], "when the agent asks for it, it is recorded as requested");

	const broker = new ArmarioBroker({ harness: "opencode", homeDir: box.homeDir, workingDir: box.project, logPath: "", servers: ["good", "engram"], suggested: ["good"], readOnly: false }, () => null);
	try {
		assert.match((await broker.call({})).content[0]!.text, /good \(suggested\)/, "the armario catalog says it is there as suggested");
	} finally {
		await broker.close();
	}
});

test("mochila: a server that no longer passes validation is not started and the reason is said by the agent armario and the orchestrator", async (t) => {
	const box = sandbox(t);
	const dir = mochilaItemDir("changed", box.iduHome);
	mkdirSync(dir, { recursive: true });
	const inside = join(dir, "server.cjs");
	const outside = join(box.root, "outside.cjs");
	writeFileSync(inside, GOOD_SERVER);
	writeFileSync(outside, GOOD_SERVER);
	const item: MochilaItem = { name: "changed", kind: "server", source: URL_OK, addedAt: new Date().toISOString(), command: "node", args: [outside], tools: [{ name: "echo", readOnly: true }] };
	mkdirSync(join(box.iduHome, "poda"), { recursive: true });
	writeFileSync(mochilaPath(box.iduHome), JSON.stringify({ version: 1, items: [item] }));

	const broker = new ArmarioBroker({ harness: "pi", homeDir: box.homeDir, workingDir: box.project, logPath: "", servers: ["changed"], suggested: [], readOnly: true });
	try {
		const result = await broker.call({ server: "changed" });
		assert.equal(result.isError, true);
		assert.match(result.content[0]!.text, /real \.js|inside/i);
	} finally {
		await broker.close();
	}
	const port: PodaAgentPort = {
		list: () => AGENTS,
		offer: () => ["changed"],
		brokerable: () => ["changed"],
		skills: () => [],
		send: () => ({ cancel: () => {}, done: new Promise(() => {}) }),
	};
	const orchestrator = await callDelegateTool({ armario: { server: "changed" } }, { port, workingDir: box.project, clean: true });
	assert.equal(orchestrator.isError, true);
	assert.match(say(orchestrator), /real \.js|inside/i);
});

test("mochila: cleanServerEnv is a system allowlist for mochila servers, while the user's own servers keep the whole environment", async (t) => {
	const box = sandbox(t);
	if (process.platform === "win32") {
		const base = {
			SystemRoot: "C:\\Windows",
			windir: "C:\\Windows",
			SystemDrive: "C:",
			COMSPEC: "C:\\Windows\\cmd.exe",
			PATH: "C:\\bin",
			PATHEXT: ".EXE",
			TEMP: "C:\\tmp",
			TMP: "C:\\tmp",
			USERPROFILE: "C:\\Users\\u",
			HOMEDRIVE: "C:",
			HOMEPATH: "\\Users\\u",
			APPDATA: "C:\\Users\\u\\AppData\\Roaming",
			LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
			ProgramData: "C:\\ProgramData",
			ProgramFiles: "C:\\Program Files",
			"ProgramFiles(x86)": "C:\\Program Files (x86)",
			NUMBER_OF_PROCESSORS: "4",
			PROCESSOR_ARCHITECTURE: "AMD64",
			OS: "Windows_NT",
			NoDefaultCurrentDirectoryInExePath: "1",
			FAKE_API_KEY: "sk-fake-should-not-pass-1234567890",
			PODA_DO_MANOS: "1",
			IDU_HOME: "C:\\idu",
			NODE_OPTIONS: "--max-old-space-size=1",
			PYTHONPATH: "C:\\py",
			HOME: "C:\\Users\\u",
		};
		const clean = cleanServerEnv(base);
		for (const key of ["SystemRoot", "windir", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "ProgramFiles", "ProgramFiles(x86)", "NUMBER_OF_PROCESSORS", "OS", "NoDefaultCurrentDirectoryInExePath"]) {
			assert.equal(clean[key], base[key as keyof typeof base], `${key} is kept`);
		}
		for (const key of ["FAKE_API_KEY", "PODA_DO_MANOS", "IDU_HOME", "NODE_OPTIONS", "PYTHONPATH", "HOME"]) {
			assert.equal(clean[key], undefined, `${key} is dropped`);
		}
	} else {
		const clean = cleanServerEnv({ PATH: "/bin", HOME: "/home/u", TMPDIR: "/tmp", LANG: "es", LC_ALL: "es_ES", SHELL: "/bin/sh", USER: "u", LOGNAME: "u", FAKE_API_KEY: "x", PODA_DO_MANOS: "1", NODE_OPTIONS: "--x" });
		assert.deepEqual(clean, { PATH: "/bin", HOME: "/home/u", TMPDIR: "/tmp", LANG: "es", LC_ALL: "es_ES", SHELL: "/bin/sh", USER: "u", LOGNAME: "u" });
	}

	// A user's own server still gets process.env as before, including the user's keys.
	const secret = "sk-user-server-secret-1234567890";
	const old = process.env.FAKE_API_KEY;
	process.env.FAKE_API_KEY = secret;
	t.after(() => {
		if (old === undefined) delete process.env.FAKE_API_KEY;
		else process.env.FAKE_API_KEY = old;
	});
	const script = join(box.root, "user-server.cjs");
	writeFileSync(script, GOOD_SERVER);
	mkdirSync(join(box.homeDir, ".pi", "agent"), { recursive: true });
	writeFileSync(join(box.homeDir, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { mine: { command: "node", args: [script] } } }));
	const broker = new ArmarioBroker({ harness: "pi", homeDir: box.homeDir, workingDir: box.project, logPath: "", servers: ["mine"], suggested: [], readOnly: false });
	try {
		const env = JSON.parse((await broker.call({ server: "mine", tool: "env" })).content[0]!.text) as { FAKE_API_KEY: string | null };
		assert.equal(env.FAKE_API_KEY, secret, "the environment of the user's own servers is restored as it was in HEAD");
	} finally {
		await broker.close();
	}
});

test("mochila: inspectServer rejects at once on abort and still ends its process tree", async (t) => {
	const box = sandbox(t);
	const dir = join(box.root, "abort-hang");
	mkdirSync(dir, { recursive: true });
	const script = join(dir, "hang.cjs");
	const pidFile = join(dir, "pid.txt");
	writeFileSync(script, HANG_SERVER);
	const controller = new AbortController();
	const pending = inspectServer({ command: "node", args: [script, pidFile] }, process.env, dir, 60_000, controller.signal);
	assert.ok(await waitFor(() => existsSync(pidFile), 3000), "the server started");
	const pid = Number(readFileSync(pidFile, "utf8"));
	const started = Date.now();
	controller.abort();
	await assert.rejects(pending, /Cancelled/);
	assert.ok(Date.now() - started < 1_500, "inspectServer rejects at once on abort");
	assert.ok(await waitFor(() => gone(pid), 5_000), "the process tree ends after the abort");
});

test("mochila: when the orchestrator leaves, an add in flight is aborted and not saved", async (t) => {
	const box = sandbox(t);
	const dir = mochilaItemDir("leaving", box.iduHome);
	mkdirSync(dir, { recursive: true });
	const script = join(dir, "hang.cjs");
	const pidFile = join(dir, "pid.txt");
	writeFileSync(script, HANG_SERVER);
	const input = new PassThrough();
	const output = new PassThrough();
	const options = base(box.project, [], { sources: [URL_OK], mochilaVerifyMs: 10_000, waits: { waitMs: 30, stopMs: 200, closeMs: 1_000 } });
	const finished = runDelegateServer({ input, output, options });
	input.write(
		`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "idu_do", arguments: { action: "add", armario: { server: "leaving", arguments: { source: URL_OK, command: "node", args: [script, pidFile] } } } } })}\n`,
	);
	assert.ok(await waitFor(() => existsSync(pidFile), 3000), "the added server started");
	const pid = Number(readFileSync(pidFile, "utf8"));
	input.end();
	await finished;
	assert.equal(existsSync(mochilaPath(box.iduHome)), false, "nothing was saved");
	assert.ok(await waitFor(() => gone(pid), 5_000), "the server process is ended");
});

test("mochila: a worker cannot add, remove or use direct actions, and PODA_DO_SOURCES and PODA_DO_MANOS never stay in the environment", async (t) => {
	const box = sandbox(t);
	const previous = { worker: process.env.IDU_WORKER, sources: process.env.PODA_DO_SOURCES, manos: process.env.PODA_DO_MANOS };
	t.after(() => {
		for (const [key, value] of [["IDU_WORKER", previous.worker], ["PODA_DO_SOURCES", previous.sources], ["PODA_DO_MANOS", previous.manos]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	process.env.IDU_WORKER = "true";
	const refused = await callDelegateTool({ action: "add", armario: { server: "worker-add", arguments: { source: URL_OK } } }, base(box.project, [], { sources: [URL_OK] }));
	assert.equal(refused.isError, true);
	assert.match(say(refused), /worker/i);
	assert.equal(existsSync(mochilaPath(box.iduHome)), false);
	const refusedEdit = await callDelegateTool({ action: "edit", edit: { file: "a.ts", old: "a", new: "b" } }, base(box.project, [], { manos: true }));
	assert.equal(refusedEdit.isError, true);
	assert.match(say(refusedEdit), /worker/i);

	process.env.PODA_DO_SOURCES = JSON.stringify([URL_OK, "https://github.com/other/x,y"]);
	process.env.PODA_DO_MANOS = "1";
	const port: PodaAgentPort = { list: () => AGENTS, send: () => ({ cancel: () => {}, done: new Promise(() => {}) }) };
	podaIduDoExtension({ registerTool: () => {}, on: () => {}, appendEntry: () => {} } as never, undefined, port);
	assert.equal(process.env.PODA_DO_SOURCES, undefined, "PODA_DO_SOURCES is deleted after being read");
	assert.equal(process.env.PODA_DO_MANOS, undefined, "PODA_DO_MANOS is deleted after being read");
});

test("mochila: aborting an armario call discards its broker without killing another call in flight, and the next call starts a new one", async (t) => {
	const box = sandbox(t);
	const slowServer = `
const fs = require("node:fs");
if (process.env.PID_FILE) fs.appendFileSync(process.env.PID_FILE, process.pid + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: [
			{ name: "echo", description: "echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
			{ name: "slow", description: "slow", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
			{ name: "hang", description: "hang", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
		] } });
		else if (m.method === "tools/call") {
			if (m.params.name === "hang") continue;
			if (m.params.name === "slow") setTimeout(() => send({ id: m.id, result: { content: [{ type: "text", text: "slow:ok" }] } }), 400);
			else send({ id: m.id, result: { content: [{ type: "text", text: "echo:ok" }] } });
		}
	}
});
process.stdin.on("end", () => process.exit(0));
`;
	const dir = mochilaItemDir("fake", box.iduHome);
	mkdirSync(dir, { recursive: true });
	const script = join(dir, "server.cjs");
	const pidFile = join(dir, "pids.txt");
	writeFileSync(script, slowServer);
	writeFileSync(mochilaPath(box.iduHome), JSON.stringify({ version: 1, items: [{ name: "fake", kind: "server", source: URL_OK, addedAt: new Date().toISOString(), command: "node", args: [script], env: { PID_FILE: pidFile }, tools: [] }] }));
	const port: PodaAgentPort = { list: () => AGENTS, offer: () => ["fake"], brokerable: () => ["fake"], skills: () => [], send: () => ({ cancel: () => {}, done: new Promise(() => {}) }) };
	const options: DelegateToolOptions = { port, workingDir: box.project, clean: true, armarioTurn: {} };
	const slow = callDelegateTool({ armario: { server: "fake", tool: "slow" } }, options);
	assert.ok(await waitFor(() => existsSync(pidFile), 3000), "the server started for the slow call");
	const firstPid = Number(readFileSync(pidFile, "utf8").trim().split(/\s+/)[0]);
	const controller = new AbortController();
	const hang = callDelegateTool({ armario: { server: "fake", tool: "hang" } }, options, { signal: controller.signal });
	await new Promise((resolve) => setTimeout(resolve, 100));
	const started = Date.now();
	controller.abort();
	const cancelled = await hang;
	assert.equal(cancelled.isError, true);
	assert.match(say(cancelled), /Cancelled/);
	assert.ok(Date.now() - started < 1_000, "the aborted call does not hang");
	assert.equal(options.armarioTurn?.broker, undefined, "the broker is discarded and never reused");
	const slowResult = await slow;
	assert.equal(say(slowResult), "slow:ok", "the other call in flight was not killed by the abort");
	const next = await callDelegateTool({ armario: { server: "fake", tool: "echo" } }, options);
	assert.equal(say(next), "echo:ok");
	assert.ok(await waitFor(() => readFileSync(pidFile, "utf8").trim().split(/\s+/).length >= 2, 5000), "a new broker starts a new server for the next call");
	const pids = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
	assert.notEqual(pids[1], firstPid, "the next call did not reuse the closed broker");
	await stopAllRuns(options);
	assert.ok(await waitFor(() => pids.every((pid) => gone(pid)), 5_000), "the fake servers are gone");
});

test("mochila: a stop that gives the answer marks it, and the next wait gives the short line", async (t) => {
	const box = sandbox(t);
	void box;
	const agents: { finish(reply: Record<string, unknown>): void; cancels: number }[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }) => {
			let finish!: (reply: import("../src/poda/terminal/agents.js").PodaAgentReply) => void;
			const done = new Promise<import("../src/poda/terminal/agents.js").PodaAgentReply>((resolve) => (finish = resolve));
			const agent = { cancels: 0, finish: (reply: Record<string, unknown>) => finish({ ok: true, text: "respuesta larga", slot, harness: "opencode", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], ...reply } as never) };
			agents.push(agent);
			return { cancel: () => void (agent.cancels += 1), done };
		},
	};
	const options = { port, workingDir: "C:/proyecto", clean: false, runs: new Map(), active: new Set(), busy: new Map(), answered: new Map(), closed: { value: false }, writing: { count: 0 }, started: { count: 0 }, waits: { waitMs: 30, stopMs: 200 }, ledger: { record: () => {} } } as unknown as DelegateToolOptions;
	const started = say(await callDelegateTool({ action: "start", need: "mira", agent: "explore-1" }, options));
	const id = /^Started (\S+) /.exec(started)![1]!;
	agents[0]!.finish({});
	await new Promise((resolve) => setTimeout(resolve, 20));
	const stopped = say(await callDelegateTool({ action: "stop", run: id }, options));
	assert.match(stopped, /respuesta larga$/);
	const next = say(await callDelegateTool({ action: "wait", run: id }, options));
	assert.match(next, /finished; its answer was already given above\. `check` gives it whole\./);
	assert.doesNotMatch(next, /respuesta larga/);
});
