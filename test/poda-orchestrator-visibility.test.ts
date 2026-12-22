import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { activityOfLine, runActivity } from "../src/poda/terminal/activity.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import type { ArmarioRecord } from "../src/poda/terminal/armario.js";
import { callDelegateTool, PODA_DO_TOOL, podaConversationName, podaDoTool, projectSnapshot, type ArmarioStore } from "../src/poda/terminal/delegate-server.js";
import { newClaudeStreamState, readClaudeStreamLine, readPiStreamLine } from "../src/poda/terminal/orchestrator.js";
import { podaRunTokens } from "../src/poda/terminal/info.js";
import { chooseAvailableSlot } from "../src/slot-availability.js";
import type { IduProfile } from "../src/types.js";

test("activity: what an agent did is read the same way from every CLI, whole messages only", () => {
	const commandcode = [
		// The deltas that build a message are not read: the whole message is.
		'{"type":"event","event":{"type":"message_update","content":[{"type":"thinking","thinking":"a medias"}]}}',
		'{"type":"event","event":{"type":"message_end","content":[{"type":"thinking","thinking":"El directorio parece vacío.\\nMiro el padre."},{"type":"text","text":"Voy."},{"type":"tool_use","name":"powershell","input":{"command":"git status --short"}}]}}',
	].join("\n");
	assert.deepEqual(runActivity(commandcode), ["· piensa: El directorio parece vacío. Miro el padre.", "→ powershell: git status --short"]);
	assert.deepEqual(activityOfLine('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"src/a.ts"}}]}}'), ["→ Read: src/a.ts"]);
	assert.deepEqual(activityOfLine('{"type":"tool_execution_start","toolName":"read","args":{"path":"README.md"}}'), ["→ read: README.md"]);
	assert.deepEqual(activityOfLine('{"type":"tool_use","part":{"type":"tool","tool":"shell","state":{"status":"completed","input":{"command":"ls"}}}}'), ["→ shell: ls"]);
	assert.deepEqual(activityOfLine('{"type":"reasoning","part":{"type":"reasoning","text":"Delego en explore"}}'), ["· piensa: Delego en explore"]);
	assert.deepEqual(activityOfLine('{"type":"item.started","item":{"type":"command_execution","command":"git log -1"}}'), ["→ shell: git log -1"]);
	assert.deepEqual(activityOfLine('{"type":"item.completed","item":{"type":"reasoning","text":"Reviso el diff"}}'), ["· piensa: Reviso el diff"]);
	// idu_do says who and what.
	assert.deepEqual(activityOfLine('{"type":"tool_use","part":{"tool":"idu-pi_idu_do","state":{"input":{"agent":"explore","need":"revisa las ramas"}}}}'), ["→ idu-pi_idu_do: explore: revisa las ramas"]);
	assert.deepEqual(activityOfLine("not json"), []);
	assert.ok(activityOfLine(`{"type":"tool_execution_start","toolName":"bash","args":{"command":"${"x".repeat(500)}"}}`)[0]!.length <= 200, "a line stays short");
	const many = Array.from({ length: 100 }, (_, i) => `{"type":"tool_execution_start","toolName":"read","args":{"path":"f${i}"}}`).join("\n");
	assert.deepEqual(runActivity(many, 3), ["→ read: f97", "→ read: f98", "→ read: f99"], "the last ones, oldest first");
});

test("orchestrator: what it thinks before it answers or delegates is shown, for Claude and for Pi", () => {
	const claude = newClaudeStreamState();
	assert.equal(readClaudeStreamLine(claude, '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"Esto lo sabe PODA: no delego."}]}}'), "· piensa: Esto lo sabe PODA: no delego.");
	assert.match(readClaudeStreamLine(claude, '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__idu-pi__idu_do","input":{"agent":"explore"}}]}}') ?? "", /^idu_do explore/);
	// Text blocks of assistant events are progress while the turn lasts, never the answer yet.
	assert.equal(readClaudeStreamLine(claude, '{"type":"assistant","message":{"content":[{"type":"text","text":"Voy a revisar\\n  el archivo"}]}}'), "· dice: Voy a revisar el archivo");
	assert.equal(claude.text, null, "only result is the answer");
	assert.doesNotMatch(readClaudeStreamLine(newClaudeStreamState(), '{"type":"assistant","message":{"content":[{"type":"text","text":"usa sk-abcdefghijklmnopqrstuvwxyz123456"}]}}') ?? "", /abcdefghijklmnopqrstuvwxyz123456/);
	assert.equal(readClaudeStreamLine(claude, JSON.stringify({ type: "result", subtype: "success", result: "Voy a revisar el archivo", session_id: "s-1" })), null);
	assert.equal(claude.text, "Voy a revisar el archivo");
	const pi = newClaudeStreamState();
	assert.equal(readPiStreamLine(pi, '{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"Delego la revisión"},{"type":"text","text":"Voy"}]}}'), "· piensa: Delego la revisión");
});

const AGENTS: readonly PodaAgentInfo[] = [{ slot: "explore-1", harness: "opencode", model: "flash", effort: "", role: "Exploración", canWrite: false }];

test("idu_do: the real server over stdio keeps action and run in its schema, and so does the tool the orchestrator sees", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-tools-"));
	let child: ReturnType<typeof spawn> | null = null;
	try {
		child = spawn(process.execPath, [fileURLToPath(new URL("../src/poda/terminal/delegate-server.js", import.meta.url))], {
			env: { ...process.env, IDU_HOME: root, PODA_DO_CWD: root },
			stdio: ["pipe", "pipe", "ignore"],
			windowsHide: true,
		});
		let output = "";
		const listed = await new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`no tools/list answer: ${output}`)), 10_000);
			child!.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
				output += chunk;
				const line = output.split(/\r?\n/).find((candidate) => candidate.includes('"id":2') && candidate.includes('"result"'));
				if (!line) return;
				clearTimeout(timer);
				const reply = JSON.parse(line) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { type?: string; enum?: string[] }> } }[] } };
				resolve(JSON.stringify(reply.result.tools.find((tool) => tool.name === "idu_do")!));
			});
			child!.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
			child!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
		});
		const tool = JSON.parse(listed) as { inputSchema: { properties: Record<string, { type?: string; enum?: string[] }> } };
		assert.deepEqual(tool.inputSchema.properties.action?.enum, ["start", "list", "check", "wait", "stop", "edit", "undo", "test", "add", "remove"]);
		assert.equal(tool.inputSchema.properties.run?.type, "string");
		assert.deepEqual(tool.inputSchema, PODA_DO_TOOL.inputSchema);
		assert.deepEqual(podaDoTool({ workingDir: root }).inputSchema, PODA_DO_TOOL.inputSchema);
	} finally {
		if (child) {
			child.kill();
			await new Promise((done) => child!.once("close", done));
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("idu_do: the orchestrator learns where the project is, that the tool is all it has, and which conversation this is", async () => {
	const tool = podaDoTool({ workingDir: "C:\\Users\\u\\proyecto" });
	assert.deepEqual(tool.inputSchema, PODA_DO_TOOL.inputSchema);
	assert.match(tool.description, /This tool is all you have; it works in the user's project, C:\\Users\\u\\proyecto; your own folder is empty on purpose/);
	assert.ok(tool.description.length < 1_000, "the orchestrator pays for every character of it, in every turn");

	const conversation = podaConversationName({ PODA_ORCH_CLI: "opencode", PODA_ORCH_SESSION: "ses_abc", PODA_TERMINAL_ID: "433a082f", PODA_TURN_ID: "3" });
	assert.equal(conversation, "opencode, session ses_abc; PODA screen 433a082f, turn 3");
	assert.match(podaConversationName({ PODA_ORCH_CLI: "opencode", PODA_TURN_ID: "1" }), /a new session .*\/uso/);

	const port: PodaAgentPort = { list: () => AGENTS, send: () => assert.fail("listing starts no agent") };
	const listed = await callDelegateTool({}, { port, workingDir: "C:/proyecto", clean: true, conversation });
	assert.match(listed.content[0]!.text, /^Project: C:\/proyecto\nFolder: does not exist yet\.\nThis conversation: opencode, session ses_abc; PODA screen 433a082f, turn 3\n\nThis turn can still start 12 of 12 delegations, at most 4 at once\.\nAgents/);
});

test("idu_do: when the CLI that took the run cannot carry the armario, the orchestrator is told the agent had only its own tools", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-visibility-"));
	try {
		mkdirSync(join(root, "requests"));
		const port: PodaAgentPort = {
			list: () => AGENTS,
			offer: () => ["codegraph"],
			brokerable: () => ["codegraph"],
			skills: () => [],
			// explore-1 is opencode, but its account is spent: idu-pi gave the run to Command Code.
			send: (): PodaAgentCall => {
				const reply: PodaAgentReply = { ok: true, text: "hecho", slot: "explore-1", harness: "commandcode", model: "deepseek", sessionId: "s", durationMs: 1000, tokens: null, notes: [], logPath: "run.log", delivered: [] };
				return { cancel: () => {}, done: Promise.resolve(reply) };
			},
		};
		const records: ArmarioRecord[] = [];
		let n = 0;
		const store: ArmarioStore = { history: () => records, record: (r) => void records.push(r), readLog: () => "", requestLog: () => join(root, "requests", `${++n}.jsonl`), takeRequests: () => [] };
		const result = await callDelegateTool({ need: "mira las ramas", agent: "explore-1" }, { port, workingDir: root, clean: true, armario: store });
		assert.match(result.content[0]!.text, /^explore-1 \(commandcode · deepseek\) · 1 s\narmario: not available on commandcode, which takes no MCP servers; the agent had only its own tools\n\nhecho$/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a run that carries servers of its own falls back first to a slot whose CLI can take them", async () => {
	const slot = (harness: string, model: string): IduProfile => ({ harness: harness as IduProfile["harness"], model, provider: "p", permissions: "read-only", description: "Exploración" });
	const profiles = { "explore-1": slot("opencode", "a"), "explore-2": slot("commandcode", "b"), "explore-3": slot("codex", "c") };
	const problemOf = async (name: string) => (name === "explore-1" ? { reason: "sin cuota", blocks: true } : null);
	assert.equal((await chooseAvailableSlot({ profiles, profileName: "explore-1", problemOf })).profileName, "explore-2", "without servers, the order of the role");
	const preferred = await chooseAvailableSlot({ profiles, profileName: "explore-1", problemOf, prefer: (profile) => profile.harness !== "commandcode" });
	assert.equal(preferred.profileName, "explore-3");
	// When nobody that takes them is free, the run still goes on, without them.
	const busy = async (name: string) => (name === "explore-2" ? null : { reason: "sin cuota", blocks: true });
	assert.equal((await chooseAvailableSlot({ profiles, profileName: "explore-1", problemOf: busy, prefer: (profile) => profile.harness !== "commandcode" })).profileName, "explore-2");
});

test("activity: a key is hidden after the JSON is decoded, and a strange value never breaks the reader", () => {
	const escaped = '{"type":"tool_execution_start","toolName":"bash","args":{"command":"curl -H \\"Authorization: Bearer\\u0020sk-abcdefghijklmnopqrstuvwxyz123456\\""}}';
	const [line] = activityOfLine(escaped);
	assert.ok(line && !line.includes("abcdefghijklmnopqrstuvwxyz123456"), line);
	assert.doesNotMatch(readClaudeStreamLine(newClaudeStreamState(), '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"le paso la clave sk-abcdefghijklmnopqrstuvwxyz123456"}]}}') ?? "", /abcdefghijklmnopqrstuvwxyz123456/);
	assert.deepEqual(activityOfLine('{"type":"item.started","item":{"type":"mcp_tool_call","server":{"toString":1},"tool":"x"}}'), ["→ mcp.x"]);
	assert.deepEqual(activityOfLine('{"type":"tool_execution_start","toolName":"read","args":{"path":[{"toString":1}]}}'), ["→ read"]);
});

test("agents' tokens: the cache counts as input once, whichever way the CLI reports it, and reasoning reported apart counts as output", () => {
	const usage = (tokens: Record<string, number | null>, mode?: "additive_disjoint") => ({ harness: "x", tokens: { inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null, ...tokens }, reportedCostUsd: null, captured: true, incomplete: false, ...(mode ? { reasoningAccountingMode: mode } : {}) });
	// Command Code and Codex count the cache inside the input.
	assert.deepEqual(podaRunTokens("commandcode", usage({ inputTokens: 126421, outputTokens: 3271, cacheReadTokens: 106496 })), { input: 126421, output: 3271, cached: 106496 });
	// Claude and OpenCode give it apart; OpenCode's reasoning is apart from its output.
	assert.deepEqual(podaRunTokens("claude", usage({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 5000, cacheWriteTokens: 200 })), { input: 5300, output: 10, cached: 5000 });
	assert.deepEqual(podaRunTokens("opencode", usage({ inputTokens: 100, outputTokens: 287, reasoningTokens: 1077, cacheReadTokens: 50 })), { input: 150, output: 1364, cached: 50 });
	// A cache larger than the input of an unknown CLI can only be apart.
	assert.deepEqual(podaRunTokens("qwen", usage({ inputTokens: 100, outputTokens: 1, cacheReadTokens: 5000 }, "additive_disjoint")), { input: 5100, output: 1, cached: 5000 });
	// What idu-pi measured wins: reasoning already inside the output is not added again.
	assert.deepEqual(podaRunTokens("opencode", { ...usage({ inputTokens: 100, outputTokens: 300, reasoningTokens: 200 }), reasoningAccountingMode: "inclusive_in_output" }), { input: 100, output: 300, cached: null });
	assert.equal(podaRunTokens("codex", undefined), null);
});

test("orchestrator: whatever its session shows on screen is hidden when it holds a key, tool arguments included", async () => {
	const { idupiOrchestratorPort } = await import("../src/poda/terminal/orchestrator.js");
	const seen: string[] = [];
	const script = [
		'{"type":"system","subtype":"init","session_id":"S","tools":["mcp__idu-pi__idu_do"],"mcp_servers":[{"name":"idu-pi","status":"connected"}],"slash_commands":[],"skills":[],"plugins":[]}',
		'{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__idu-pi__idu_do","input":{"agent":"explore","need":"usa sk-abcdefghijklmnopqrstuvwxyz123456"}}]}}',
	];
	const port = idupiOrchestratorPort({ launcher: () => ({ command: process.execPath, args: ["-e", `for (const l of ${JSON.stringify(script)}) console.log(l)`] }) });
	const call = port.send({ config: { cli: "claude", profile: "principal", model: "sonnet", effort: "auto" }, text: "hola", sessionId: null, workingDir: process.cwd(), onActivity: ({ text }) => void seen.push(text) });
	const reply = await call.done;
	assert.equal(reply.violation, undefined, `the clean inventory is not a violation: ${reply.text}`);
	// When nothing was seen, the reply says why: the CLI may not have started at all.
	assert.ok(seen.length > 0 && seen.every((line) => !line.includes("abcdefghijklmnopqrstuvwxyz123456")), seen.join("\n") || `nothing seen: ${reply.text}`);
});

test("idu_do: the orchestrator knows from the start that agents that write change the project, and no one has to allow them", async () => {
	const description = podaDoTool({ workingDir: "C:/p" }).description;
	assert.match(description, /Agents that write \(work\) change the project directly/);
	assert.doesNotMatch(description, /escritura|ask the user|you cannot read/);
	let sent = 0;
	const port: PodaAgentPort = {
		list: () => [{ slot: "work-1", harness: "opencode", model: "m", effort: "", role: "Trabajo", canWrite: true }],
		send: (params) => {
			sent += 1;
			return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "hecho", slot: params.slot, harness: "opencode", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [] }) };
		},
	};
	const done = await callDelegateTool({ need: "arregla", agent: "work-1" }, { port, workingDir: "C:/p", clean: false });
	assert.equal(done.isError, undefined);
	assert.equal(sent, 1);
});

test("working panel: tokens are short enough for its column", async () => {
	const { compactTokens } = await import("../src/poda/terminal/render.js");
	assert.deepEqual([950, 12_400, 1_424_299].map(compactTokens), ["950", "12k", "1,4M"]);
});

test("fleet: a model or slot that begins like a flag is refused before idu-pi is started", async () => {
	const { idupiAgentPort } = await import("../src/poda/terminal/agents.js");
	const port = idupiAgentPort();
	for (const [slot, model] of [["work-2", "--test-terminals"], ["-x", "m"], ["work-2", "a b"]] as const) {
		const result = await port.setModel!({ slot, model, workingDir: process.cwd(), previous: "m" });
		assert.deepEqual(result, { ok: false, message: "ese nombre de modelo no es válido" }, `${slot} ${model}`);
	}
});

test("idu_do: `look` shows a folder or a file of the project at once, starts no agent, and stays inside the project", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "poda-look-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	const port: PodaAgentPort = { list: () => [], send: () => assert.fail("look never starts an agent") };
	const options = { port, workingDir: project, clean: true };
	const say = async (args: unknown) => (await callDelegateTool(args, options)).content[0]!.text;
	assert.equal(await say({ look: "." }), ".: empty folder.");
	mkdirSync(join(project, "src"));
	writeFileSync(join(project, "README.md"), "# Hola\n");
	writeFileSync(join(project, "logo.png"), Buffer.from([0x89, 0x50, 0, 0, 1]));
	assert.equal(await say({ look: "." }), ".: 3 entries\nsrc/\nlogo.png  5 B\nREADME.md  7 B");
	assert.equal(await say({ look: "README.md" }), "README.md · 7 B\n\n# Hola\n");
	assert.match(await say({ look: "logo.png" }), /binary, not shown/);
	for (const outside of ["..", "../otro", process.platform === "win32" ? "C:\\Windows\\win.ini" : "/etc/hosts"]) {
		const result = await callDelegateTool({ look: outside }, options);
		assert.deepEqual([result.isError, /not inside the project/.test(result.content[0]!.text)], [true, true], outside);
	}
	assert.equal((await callDelegateTool({ look: "no-esta.txt" }, options)).isError, true);
	assert.equal((await callDelegateTool({ look: ".", agent: "work-1" }, options)).isError, true, "look is PODA's own: an agent is not sent for it");
});

test("idu_do: `look` reads numbered ranges, around a line and literal searches, and redacts secrets", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "poda-look-ranges-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	const port: PodaAgentPort = { list: () => [], send: () => assert.fail("look never starts an agent") };
	const options = { port, workingDir: project, clean: true };
	const say = async (args: unknown) => (await callDelegateTool(args, options)).content[0]!.text;
	const many = Array.from({ length: 200 }, (_, index) => `line ${index + 1} here`).join("\n");
	writeFileSync(join(project, "many.txt"), `${many}\n`);
	const range = await say({ look: "many.txt:120-123" });
	assert.match(range, /many\.txt:120-123/);
	assert.match(range, /\n120: line 120 here\n121: line 121 here\n122: line 122 here\n123: line 123 here$/);
	assert.doesNotMatch(range, /\b119: /);
	const around = await say({ look: "many.txt:120" });
	assert.match(around, /\n90: line 90 here\n/);
	assert.match(around, /\n120: line 120 here\n/);
	assert.match(around, /\n149: line 149 here/);
	assert.doesNotMatch(around, /\n150: /);
	assert.match(around, /lines 90-149/);
	// Literal, case-insensitive search with two lines of context and at most 40 matches.
	const searchable = Array.from({ length: 80 }, (_, index) => (index % 2 === 0 ? `Needle ${index + 1}` : `filler ${index + 1}`)).join("\n");
	writeFileSync(join(project, "search.txt"), `${searchable}\n`);
	const found = await say({ look: "search.txt?NEEDLE" });
	assert.match(found, /\n1: Needle 1\n2: filler 2\n3: Needle 3\n/);
	assert.match(found, /\n2: filler 2\n/);
	assert.equal([...found.matchAll(/Needle/g)].length, 40, "at most 40 matches");
	assert.match(found, /40 matches/);
	// A path that exists exactly as written wins over the syntax; a Windows drive path is not split.
	const nested = join(project, "nested.txt");
	writeFileSync(nested, "first line\nsecond line\n");
	assert.match(await say({ look: nested }), /first line\nsecond line/);
	if (process.platform !== "win32") writeFileSync(join(project, "odd:1-2"), "literal name\n");
	if (process.platform !== "win32") assert.match(await say({ look: "odd:1-2" }), /literal name/);
	// Secrets in .env and key files are redacted, and the answer says so.
	const secret = `${"sk-proj-"}${"abcdefghijklmnopqrstuvwxyz1234567890"}`;
	writeFileSync(join(project, ".env"), `OPENAI_API_KEY=${secret}\nDB_PASSWORD=supersecretvalue123\nPORT=3000\n`);
	const env = await say({ look: ".env" });
	assert.equal(env.includes(secret), false);
	assert.equal(env.includes("supersecretvalue123"), false);
	assert.match(env, /\[secrets redacted\]/);
	assert.match(env, /PORT=3000/);
	const searchedSecret = await say({ look: ".env?PASSWORD" });
	assert.equal(searchedSecret.includes("supersecretvalue123"), false);
	assert.match(searchedSecret, /\[secrets redacted\]/);
	// Same containment checks with the range syntax.
	assert.equal((await callDelegateTool({ look: "../fuera.txt:1-2" }, options)).isError, true);
});

test("idu_do: `look` summarises a large file with its first 80 lines, a declaration index and the range syntax, and reads beyond 60 kB", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "poda-look-large-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	const port: PodaAgentPort = { list: () => [], send: () => assert.fail("look never starts an agent") };
	const options = { port, workingDir: project, clean: true };
	const say = async (args: unknown) => (await callDelegateTool(args, options)).content[0]!.text;
	const source = Array.from({ length: 1000 }, (_, index) => `export const value${index} = "${"x".repeat(60)}";`).join("\n");
	assert.ok(source.length > 60_000);
	writeFileSync(join(project, "big.ts"), `${source}\n`);
	const summary = await say({ look: "big.ts" });
	assert.match(summary, /large file: first 80 lines/);
	assert.match(summary, /\n1: export const value0/);
	assert.match(summary, /\n80: export const value79/);
	assert.doesNotMatch(summary, /\n81: export const value80/);
	assert.match(summary, /Top-level declarations:\n1: value0\n/);
	assert.match(summary, /look "big\.ts:120-180" for a line range, "big\.ts:120" around a line, or "big\.ts\?text" to search/);
	const far = await say({ look: "big.ts:990-992" });
	assert.match(far, /\n990: export const value989/);
	assert.match(far, /\n992: export const value991/);
	const py = Array.from({ length: 300 }, (_, index) => `def fn_${index}():  # ${"y".repeat(60)}\n    return ${index}`).join("\n");
	writeFileSync(join(project, "big.py"), `${py}\n`);
	const pySummary = await say({ look: "big.py" });
	assert.match(pySummary, /Top-level declarations:\n1: fn_0\n/);
	const md = Array.from({ length: 300 }, (_, index) => `# Heading ${index}\n${"text ".repeat(20)}`).join("\n");
	writeFileSync(join(project, "big.md"), `${md}\n`);
	const mdSummary = await say({ look: "big.md" });
	assert.match(mdSummary, /Top-level declarations:\n1: Heading 0\n/);
});

test("idu_do: the free listing shows the project as it is, so an empty folder is not sent to an agent to find out", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "poda-snapshot-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	const [folder, git] = projectSnapshot(project);
	assert.equal(folder, "Folder: empty.");
	// A folder under the system's temp is not inside a repository on any runner, unless git is missing.
	assert.match(git!, /^Git: (not a repository|not available)\.$/);
	writeFileSync(join(project, "index.html"), "<p>x</p>");
	mkdirSync(join(project, "app"));
	assert.equal(projectSnapshot(project)[0], "Folder: 2 entries: app/, index.html");
	assert.deepEqual(projectSnapshot(join(project, "no-existe")), ["Folder: does not exist yet."]);
	const port: PodaAgentPort = { list: () => [], send: () => assert.fail("the listing starts nothing") };
	const listed = (await callDelegateTool({}, { port, workingDir: project, clean: false })).content[0]!.text;
	assert.match(listed, new RegExp(`^Project: .*\\nFolder: 2 entries: app/, index\\.html\\nGit: `));
});

test("idu_do: the snapshot reads git: branch, changes and remotes", async (t) => {
	const { spawnSync } = await import("node:child_process");
	if (spawnSync("git", ["--version"]).error) return t.skip("git is not installed");
	const project = mkdtempSync(join(tmpdir(), "poda-git-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	spawnSync("git", ["-C", project, "init", "-q", "-b", "main"]);
	writeFileSync(join(project, "a.txt"), "a");
	assert.equal(projectSnapshot(project)[1], "Git: No commits yet on main, 1 changed, no remote.");
	spawnSync("git", ["-C", project, "remote", "add", "origin", "https://example.invalid/x.git"]);
	assert.match(projectSnapshot(project)[1]!, /remotes origin\.$/);
	mkdirSync(join(project, "sub"));
	assert.match(projectSnapshot(join(project, "sub"))[1]!, /inside the repository at /);
	// A plain `git status` runs the file monitor the repository names in its own config: looking must not.
	const marker = join(project, "ran-marker");
	spawnSync("git", ["-C", project, "config", "core.fsmonitor", `touch "${marker.replace(/\\/g, "/")}"`]);
	projectSnapshot(project);
	assert.equal(existsSync(marker), false, "the project's file monitor was run");
});

test("idu_do: `look` names a link inside a folder without following it, and never blocks on a pipe", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "poda-look-links-"));
	const outside = mkdtempSync(join(tmpdir(), "poda-look-outside-"));
	t.after(() => {
		rmSync(project, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});
	writeFileSync(join(outside, "secreto.txt"), "no");
	symlinkSync(outside, join(project, "salida"), "junction");
	const port: PodaAgentPort = { list: () => [], send: () => assert.fail("look never starts an agent") };
	const options = { port, workingDir: project, clean: true };
	assert.equal((await callDelegateTool({ look: "." }, options)).content[0]!.text, ".: 1 entries\nsalida@");
	assert.equal((await callDelegateTool({ look: "salida/secreto.txt" }, options)).isError, true, "what the link leads to is outside");
	if (process.platform === "win32") return;
	const { spawnSync } = await import("node:child_process");
	if (spawnSync("mkfifo", [join(project, "tubo")]).status !== 0) return t.skip("mkfifo is not available");
	const piped = await callDelegateTool({ look: "tubo" }, options);
	assert.deepEqual([piped.isError, /not a regular file/.test(piped.content[0]!.text)], [true, true]);
});

test("idu_do: supports explicit skills, maxSeconds budget timeout, and compact audit trail", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-do-enhancements-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "requests"), { recursive: true });
	const runLog = join(root, "worker.log");
	writeFileSync(runLog, '{"type":"tool_execution_start","toolName":"read","args":{"path":"package.json"}}\n', "utf8");

	let receivedSuggested: readonly string[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		offer: () => ["codegraph"],
		brokerable: () => ["codegraph"],
		skills: () => ["web-craft", "soul-icons"],
		send: ({ armario }): PodaAgentCall => {
			receivedSuggested = armario?.suggested ?? [];
			return {
				cancel: () => {},
				done: Promise.resolve({ ok: true, text: "listo", slot: "explore-1", harness: "opencode", model: "flash", sessionId: "s-1", durationMs: 1000, tokens: null, notes: [], logPath: runLog, delivered: [] }),
			};
		},
	};
	const records: ArmarioRecord[] = [];
	let n = 0;
	const store: ArmarioStore = { history: () => records, record: (r) => void records.push(r), readLog: (p) => (p === runLog ? '{"type":"tool_execution_start","toolName":"read","args":{"path":"package.json"}}\n' : ""), requestLog: () => join(root, "requests", `${++n}.jsonl`), takeRequests: () => [] };
	const res = await callDelegateTool({ agent: "explore-1", need: "revisa", skills: ["soul-icons"] }, { port, workingDir: root, clean: true, armario: store });
	assert.equal(res.isError, undefined);
	assert.equal(receivedSuggested[0], "soul-icons");
	assert.match(res.content[0]!.text, /audit: tools: read: package\.json · log: /);

	const badSkill = await callDelegateTool({ agent: "explore-1", need: "revisa", skills: ["no-existe"] }, { port, workingDir: root, clean: true, armario: store });
	assert.equal(badSkill.isError, true);
	assert.match(badSkill.content[0]!.text, /cannot find skill/);

	const badBudget = await callDelegateTool({ agent: "explore-1", need: "revisa", maxSeconds: 1 }, { port, workingDir: root, clean: true });
	assert.equal(badBudget.isError, true);
	assert.match(badBudget.content[0]!.text, /maxSeconds/);
});

test("idu_do: `look` redacts the whole file before selecting lines and a search never confirms a secret", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "poda-look-secret-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	const port: PodaAgentPort = { list: () => [], send: () => assert.fail("look never starts an agent") };
	const options = { port, workingDir: project, clean: true };
	const say = async (args: unknown) => (await callDelegateTool(args, options)).content[0]!.text;
	const key = `${"sk-proj-"}${"abcdefghijklmnopqrstuvwxyz1234567890"}`;
	const pemPart = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
	writeFileSync(
		join(project, "secret.pem"),
		["before", "-----BEGIN PRIVATE KEY-----", pemPart, `${pemPart}MORE`, "-----END PRIVATE KEY-----", `OPENAI_API_KEY=${key}`, "after"].join("\n") + "\n",
	);
	const range = await say({ look: "secret.pem:1-7" });
	assert.equal(range.includes(key), false);
	assert.equal(range.includes(pemPart), false);
	assert.match(range, /\n5: \n6: OPENAI_API_KEY=/);
	assert.match(range, /\n7: after\n/);
	const inside = await say({ look: "secret.pem:2-3" });
	assert.equal(inside.includes(pemPart), false);
	assert.match(inside, /2: \[REDACTED_PRIVATE_KEY\]/);
	const searched = await say({ look: `secret.pem?${pemPart}` });
	assert.equal(searched.includes(pemPart), false);
	assert.match(searched, /no line contains/);
	const searchedKey = await say({ look: `secret.pem?${key}` });
	assert.equal(searchedKey.includes(key), false);
});

test("idu_do: `look` says when a range or search only covered the partial bytes read of a huge file", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "poda-look-partial-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	const port: PodaAgentPort = { list: () => [], send: () => assert.fail("look never starts an agent") };
	const options = { port, workingDir: project, clean: true };
	const say = async (args: unknown) => (await callDelegateTool(args, options)).content[0]!.text;
	const line = (index: number) => `filler ${index} ${"x".repeat(990)}`;
	const lines = Array.from({ length: 2100 }, (_, index) => line(index + 1));
	lines[2099] = "TAIL_NEEDLE_AFTER_LIMIT";
	writeFileSync(join(project, "huge.txt"), `${lines.join("\n")}\n`);
	const range = await say({ look: "huge.txt:2100-2100" });
	assert.match(range, /partial read/);
	assert.match(range, /first 2000000 B/);
	assert.doesNotMatch(range, /the file has 2100 lines/);
	const search = await say({ look: "huge.txt?TAIL_NEEDLE" });
	assert.match(search, /partial read/);
	assert.match(search, /first 2000000 B/);
	assert.doesNotMatch(search, /^huge\.txt: no line contains/);
	const around = await say({ look: "huge.txt:2095" });
	assert.match(around, /partial read/);
});

test("partial token reports keep unknown fields null and sum only measured values", () => {
	const usage = (tokens: Record<string, number | null>) => ({ harness: "x", tokens: { inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null, ...tokens }, reportedCostUsd: null, captured: true, incomplete: false });
	assert.deepEqual(podaRunTokens("claude", usage({ inputTokens: 10 })), { input: 10, output: null, cached: null });
	assert.deepEqual(podaRunTokens("claude", usage({ cacheReadTokens: 50 })), { input: 50, output: null, cached: 50 });
	assert.deepEqual(podaRunTokens("codex", usage({ inputTokens: 100 })), { input: 100, output: null, cached: null });
	const claude = newClaudeStreamState();
	readClaudeStreamLine(claude, JSON.stringify({ type: "result", subtype: "success", result: "ok", session_id: "s", usage: { input_tokens: 4 } }));
	assert.deepEqual(claude.tokens, { input: 4, output: null });
	const claudeOutput = newClaudeStreamState();
	readClaudeStreamLine(claudeOutput, JSON.stringify({ type: "result", subtype: "success", result: "ok", session_id: "s", usage: { output_tokens: 7 } }));
	assert.deepEqual(claudeOutput.tokens, { input: null, output: 7 });
	const pi = newClaudeStreamState();
	readPiStreamLine(pi, JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { output: 5 }, content: [] } }));
	assert.deepEqual(pi.tokens, { input: null, output: 5 });
	const piSum = newClaudeStreamState();
	readPiStreamLine(piSum, JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 10 }, content: [] } }));
	readPiStreamLine(piSum, JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { cacheRead: 5 }, content: [] } }));
	assert.deepEqual(piSum.tokens, { input: 15, output: null });
});
