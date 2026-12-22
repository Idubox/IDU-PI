import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { buildWorkerArgs } from "../src/cmdline.js";
import { missingMcpsDecision } from "../src/process-manager.js";
import type { IduConfig, IduProfile } from "../src/types.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule, resolveWorkerMcpLaunch } from "../src/worker-capsule.js";
import { attributeUse, chooseSkills, needWords, predictArmario, predictSkills, predictSkillsShadow, type ArmarioRecord } from "../src/poda/terminal/armario.js";
import { listWorkerMcpOffer } from "../src/worker-capsule.js";
import {
	ARMARIO_PI_TOOLS,
	ArmarioBroker,
	armarioBrokerArgs,
	listArmarioSkills,
	parseArmarioBrokerArgs,
	readArmarioRequests,
	runArmarioBroker,
	type ArmarioBrokerSpec,
} from "../src/poda/terminal/armario-broker.js";
import { callDelegateTool, type ArmarioStore } from "../src/poda/terminal/delegate-server.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply, PodaArmarioTool } from "../src/poda/terminal/agents.js";

function sandbox(): { root: string; homeDir: string; iduHome: string; project: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "poda-broker-"));
	const homeDir = join(root, "home");
	const iduHome = join(root, "idu");
	const project = join(root, "project");
	for (const dir of [homeDir, iduHome, project]) mkdirSync(dir, { recursive: true });
	return { root, homeDir, iduHome, project, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function record(partial: Partial<ArmarioRecord>): ArmarioRecord {
	return { at: "2026-12-19T00:00:00.000Z", slot: "work-1", harness: "opencode", words: [], offered: ["codegraph", "engram"], predicted: [], asked: [], delivered: [], used: [], unknown: [], tools: {}, ok: true, ...partial };
}

/** A tiny MCP server: `echo` reads, `wipe` says it destroys. */
const FAKE_SERVER = `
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
		if (m.method === "initialize") {
			process.stdout.write("null\\n[1]\\n\\"text\\"\\n");
			send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
		}
		else if (m.method === "tools/list" && !m.params.cursor) send({ id: m.id, result: { nextCursor: "2", tools: [
			{ name: "echo", description: "Says it back", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
			{ name: "wipe", description: "Deletes", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
		] } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: [
			{ name: "plain", description: "Says nothing of what it does", inputSchema: { type: "object" } },
			{ name: "hang", description: "Never answers", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
		] } });
		else if (m.method === "tools/call" && m.params.name === "hang") {}
		else if (m.method === "tools/call" && m.params.arguments.text === "fail") send({ id: m.id, result: { content: [{ type: "text", text: "no" }], isError: true } });
		else if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: "echo:" + (m.params.arguments.text ?? "") + ":" + (process.env.HOME === process.env.EXPECT_HOME ? "home-ok" : "home-moved") }] } });
	}
});
process.stdin.on("end", () => process.exit(0));
`;

test("armario: how to start a user's MCP server is read from each CLI's configuration, with Engram read-only and no URL servers", () => {
	const box = sandbox();
	try {
		mkdirSync(join(box.homeDir, ".pi", "agent"), { recursive: true });
		writeFileSync(join(box.homeDir, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["serve", "--mcp"], env: { A: "1" } }, engram: { command: "engram", args: ["mcp"] }, remote: { url: "https://x" }, "idu-pi": { command: "idu-pi" }, memory: { command: "C:/bin/engram.exe", args: ["mcp", "--tools=agent"] }, fleet: { command: "node", args: ["C:/apps/IDU-PI/dist/src/mcp-server.js"] }, off: { command: "x", disabled: true } } }));
		mkdirSync(join(box.homeDir, ".config", "opencode"), { recursive: true });
		writeFileSync(join(box.homeDir, ".config", "opencode", "opencode.jsonc"), `{ "mcp": { "servers": { "codegraph": { "type": "local", "command": ["codegraph", "serve"], "environment": { "B": "2" } }, "context7": { "type": "remote", "url": "https://y" } } } }`);
		mkdirSync(join(box.homeDir, ".codex"), { recursive: true });
		writeFileSync(join(box.homeDir, ".codex", "config.toml"), `[mcp_servers.node_repl]\ncommand = "node"\nargs = ["repl.js"]\ncwd = "C:/r"\n`);
		writeFileSync(join(box.homeDir, ".claude.json"), JSON.stringify({ mcpServers: { blender: { command: "uvx", args: ["blender-mcp"] }, engram: { command: "node", args: ["-e", "spawn('engram', ['mcp'])"] } } }));
		const home = { homeDir: box.homeDir };

		assert.deepEqual(resolveWorkerMcpLaunch("pi", "CodeGraph", home), { command: "codegraph", args: ["serve", "--mcp"], env: { A: "1" } });
		assert.deepEqual(resolveWorkerMcpLaunch("pi", "engram", home)?.args.slice(0, 1), ["mcp"]);
		assert.match(resolveWorkerMcpLaunch("pi", "engram", home)!.args[1]!, /^--tools=/, "Engram starts with its read-only tools");
		assert.deepEqual(resolveWorkerMcpLaunch("pi", "engram", { ...home, allowEngramWrite: true })?.args, ["mcp"]);
		assert.equal(resolveWorkerMcpLaunch("pi", "remote", home), null, "a URL server is not started by command");
		assert.equal(resolveWorkerMcpLaunch("pi", "idu-pi", home), null, "idu-pi is never handed to a worker");
		assert.equal(resolveWorkerMcpLaunch("pi", "fleet", home), null, "nor under another name");
		assert.match(resolveWorkerMcpLaunch("pi", "memory", home)!.args.join(" "), /^mcp --tools=mem_search/, "Engram under another name starts read-only");
		assert.equal(resolveWorkerMcpLaunch("pi", "off", home), null, "a server the user turned off is not started");
		assert.ok(!listWorkerMcpOffer("pi", home).includes("off"));
		assert.deepEqual(resolveWorkerMcpLaunch("opencode", "codegraph", home), { command: "codegraph", args: ["serve"], env: { B: "2" } });
		assert.equal(resolveWorkerMcpLaunch("opencode", "context7", home), null);
		assert.deepEqual(resolveWorkerMcpLaunch("codex", "node_repl", home), { command: "node", args: ["repl.js"], cwd: "C:/r" });
		assert.deepEqual(resolveWorkerMcpLaunch("claude", "blender", home), { command: "uvx", args: ["blender-mcp"] });
		// Engram started through a wrapper: read-only starts Engram itself, because the wrapper's arguments are what it replaces.
		assert.equal(resolveWorkerMcpLaunch("claude", "engram", home)?.command, "engram");
		const capsule = prepareWorkerCapsule({ harness: "claude", runId: "x-engram", allowedMcps: ["engram"], homeDir: box.homeDir, iduHome: box.iduHome });
		try {
			const entry = JSON.parse(readFileSync(capsule.mcpConfigPath!, "utf8")).mcpServers.engram;
			assert.equal(entry.command, "engram");
			assert.match(entry.args.join(" "), /^mcp --tools=mem_search/);
		} finally {
			cleanupWorkerCapsule(capsule.capsuleDir, box.iduHome);
		}
		assert.equal(resolveWorkerMcpLaunch("cmdc", "codegraph", home), null);
	} finally {
		box.cleanup();
	}
});

test("armario: the armario server goes into the clean capsule of every CLI that takes MCP servers, even with none of the user's", () => {
	const box = sandbox();
	const extra = { poda: { command: "node", args: ["broker.js", "--harness", "pi"] } };
	const capsules: (string | undefined)[] = [];
	try {
		const pi = prepareWorkerCapsule({ harness: "pi", runId: "x-pi", homeDir: box.homeDir, iduHome: box.iduHome, extraMcps: extra });
		capsules.push(pi.capsuleDir);
		assert.deepEqual(JSON.parse(readFileSync(pi.mcpConfigPath!, "utf8")), { mcpServers: { poda: { command: "node", args: ["broker.js", "--harness", "pi"] } } });
		assert.deepEqual(pi.manifest.resolvedMcps, [], "the armario is not one of the user's servers");

		const claude = prepareWorkerCapsule({ harness: "claude", runId: "x-claude", homeDir: box.homeDir, iduHome: box.iduHome, extraMcps: extra });
		capsules.push(claude.capsuleDir);
		assert.ok(JSON.parse(readFileSync(claude.mcpConfigPath!, "utf8")).mcpServers.poda);

		const opencode = prepareWorkerCapsule({ harness: "opencode", runId: "x-oc", homeDir: box.homeDir, iduHome: box.iduHome, extraMcps: extra });
		capsules.push(opencode.capsuleDir);
		assert.deepEqual(JSON.parse(readFileSync(opencode.mcpConfigPath!, "utf8")).mcp, { servers: { poda: { type: "local", command: ["node", "broker.js", "--harness", "pi"], enabled: true } } });

		const codex = prepareWorkerCapsule({ harness: "codex", runId: "x-codex", homeDir: box.homeDir, iduHome: box.iduHome, extraMcps: extra });
		capsules.push(codex.capsuleDir);
		assert.deepEqual(codex.codexMcpOverrides, ['mcp_servers.poda.command="node"', 'mcp_servers.poda.args=["broker.js","--harness","pi"]']);
		// A Codex run that nobody watches cancels tools that wait for approval: only a server marked for it skips asking.
		const approved = prepareWorkerCapsule({ harness: "codex", runId: "x-codex-ro", homeDir: box.homeDir, iduHome: box.iduHome, extraMcps: { poda: { ...extra.poda, preapproved: true } } });
		capsules.push(approved.capsuleDir);
		assert.ok(approved.codexMcpOverrides?.includes('mcp_servers.poda.default_tools_approval_mode="approve"'));

		// Without the armario, a clean Pi still goes out with no MCP at all.
		const bare = prepareWorkerCapsule({ harness: "pi", runId: "x-bare", homeDir: box.homeDir, iduHome: box.iduHome });
		capsules.push(bare.capsuleDir);
		assert.equal(bare.mcpConfigPath, undefined);
	} finally {
		for (const dir of capsules) cleanupWorkerCapsule(dir, box.iduHome);
		box.cleanup();
	}
});

test("armario: a read-only clean Pi may call the armario tool on top of its allowlist", () => {
	const config = { version: "1", oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false }, clis: { pi: { command: "pi.cmd", argsTemplate: [] } }, profiles: {} } as unknown as IduConfig;
	const profile = { harness: "pi", model: "m", provider: "nan", permissions: "read-only" } as unknown as IduProfile;
	const tools = (options: Parameters<typeof buildWorkerArgs>[4]): string => {
		const { args } = buildWorkerArgs(profile, "task", [], config, options);
		return args[args.indexOf("--tools") + 1]!;
	};
	const withArmario = tools({ stock: true, capsuleMcpConfigPath: "c.json", extraReadOnlyTools: [...ARMARIO_PI_TOOLS] }).split(",");
	assert.ok(withArmario.includes("armario") && withArmario.includes("poda_armario") && withArmario.includes("read"));
	assert.ok(!tools({ stock: false, extraReadOnlyTools: [...ARMARIO_PI_TOOLS] }).split(",").includes("armario"), "only a clean capsule carries it");
});

test("armario: when idu-pi moves the run to another CLI, servers it lacks are left out only if the caller said they are optional", () => {
	assert.deepEqual(missingMcpsDecision({ missing: [], harness: "pi", movedToAnotherCli: true, optional: true }), {});
	assert.match(missingMcpsDecision({ missing: ["context7"], harness: "pi", movedToAnotherCli: true, optional: true }).note!, /^pi no tiene context7: el agente empieza sin ese servidor\.$/);
	assert.match(missingMcpsDecision({ missing: ["context7"], harness: "pi", movedToAnotherCli: false, optional: true }).refusal!, /Refusing to fall back/);
	assert.match(missingMcpsDecision({ missing: ["context7"], harness: "pi", movedToAnotherCli: true, optional: false }).refusal!, /Refusing to fall back/);
});

test("armario tool: it lists what there is, hands over a skill and the instructions, and starts a server to list and call its tools", async () => {
	const box = sandbox();
	const script = join(box.root, "fake-mcp.cjs");
	writeFileSync(script, FAKE_SERVER);
	mkdirSync(join(box.project, ".agents", "skills", "release"), { recursive: true });
	writeFileSync(join(box.project, ".agents", "skills", "release", "SKILL.md"), "---\nname: release\ndescription: How to cut a release\n---\nStep one: tag.");
	mkdirSync(join(box.homeDir, ".pi", "agent", "skills", "notes"), { recursive: true });
	writeFileSync(join(box.homeDir, ".pi", "agent", "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: >-\n  Notes that\n  span lines\nlicense: x\n---\nWrite notes.");
	mkdirSync(join(box.homeDir, ".claude", "skills", "release"), { recursive: true });
	writeFileSync(join(box.homeDir, ".claude", "skills", "release", "SKILL.md"), "---\nname: release\n---\nThe user's copy.");
	writeFileSync(join(box.project, "AGENTS.md"), "Use tabs.");
	const logPath = join(box.iduHome, "poda", "requests", "r.jsonl");
	const spec: ArmarioBrokerSpec = { harness: "pi", homeDir: box.homeDir, workingDir: box.project, logPath, servers: ["fake"], suggested: ["notes"], readOnly: true };
	const previousExpect = process.env.EXPECT_HOME;
	process.env.EXPECT_HOME = box.homeDir;
	const broker = new ArmarioBroker(spec, (name) => (name === "fake" ? { command: process.execPath, args: [script] } : null));
	try {
		assert.deepEqual(listArmarioSkills(box.project, box.homeDir).map((skill) => skill.name), ["release", "notes"], "the project's copy of a skill wins");

		const catalog = (await broker.call({})).content[0]!.text;
		assert.match(catalog, /MCP servers: fake\./);
		assert.match(catalog, /Skills \(call with `skill`\):\n- notes \(suggested\): Notes that span lines\n- release: How to cut a release/);
		assert.match(catalog, /Project instructions: AGENTS\.md\./);

		assert.match((await broker.call({ skill: "Release" })).content[0]!.text, /Step one: tag\.[\s\S]*Its folder/);
		assert.equal(listArmarioSkills(join(box.root, "nowhere"), join(box.root, "nobody")).length, 0);
		assert.match((await broker.call({ instructions: true })).content[0]!.text, /Use tabs\./);

		const tools = (await broker.call({ server: "FAKE" })).content[0]!.text;
		assert.match(tools, /- echo: Says it back\n {2}arguments: \{"type":"object"/);
		const echoed = await broker.call({ server: "fake", tool: "echo", arguments: { text: "hola" } });
		assert.deepEqual(echoed, { content: [{ type: "text", text: "echo:hola:home-ok" }] }, "the server runs in the user's home and its answer passes through");
		assert.equal((await broker.call({ server: "fake", tool: "echo", arguments: { text: "fail" } })).isError, true);

		assert.match(tools, /- plain: Says nothing of what it does \(changes things: not for this agent\)/, "the second page of tools is read too");
		const wipe = await broker.call({ server: "fake", tool: "wipe" });
		assert.equal(wipe.isError, true, "a read-only agent cannot call a tool that says it destroys");
		assert.equal((await broker.call({ server: "fake", tool: "plain" })).isError, true, "nor one that does not say it only reads");
		assert.equal((await broker.call({ server: "playwright" })).isError, true);
		assert.equal((await broker.call({ skill: "nope" })).isError, true);

		assert.deepEqual(
			readArmarioRequests(logPath).map((request) => [request.kind, request.name, request.tool ?? ""]),
			[["skill", "release", ""], ["instructions", "project", ""], ["server", "fake", ""], ["server", "fake", "echo"]],
			"only what worked is written: refused calls do not teach the decider",
		);
	} finally {
		await broker.close();
		if (previousExpect === undefined) delete process.env.EXPECT_HOME;
		else process.env.EXPECT_HOME = previousExpect;
		box.cleanup();
	}
});

test("armario tool: it speaks MCP over standard input and output, and its arguments survive a round trip", async () => {
	const spec: ArmarioBrokerSpec = { harness: "codex", homeDir: "C:/h", workingDir: "C:/p", logPath: "C:/l.jsonl", servers: ["codegraph", "engram"], suggested: [], readOnly: false };
	const args = armarioBrokerArgs("broker.js", spec);
	assert.equal(args[0], "broker.js");
	assert.deepEqual(parseArmarioBrokerArgs(args.slice(1)), spec);
	assert.equal(parseArmarioBrokerArgs([...armarioBrokerArgs("b.js", { ...spec, readOnly: true })].slice(1)).readOnly, true);

	const input = new PassThrough();
	const output = new PassThrough();
	let received = "";
	output.on("data", (chunk) => (received += chunk.toString()));
	const broker = new ArmarioBroker({ ...spec, workingDir: tmpdir(), logPath: "" }, () => null);
	const done = runArmarioBroker({ input, output, broker });
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "armario", arguments: {} } })}\n`);
	input.end();
	await done;
	const replies = received.trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3]);
	assert.equal(replies[1].result.tools.length, 1);
	assert.equal(replies[1].result.tools[0].name, "armario");
	assert.deepEqual(replies[1].result.tools[0].annotations, { readOnlyHint: false, destructiveHint: true });
	assert.deepEqual(new ArmarioBroker({ ...spec, readOnly: true }, () => null).tool().annotations, { readOnlyHint: true, destructiveHint: false });
	assert.match(replies[2].result.content[0].text, /MCP servers: codegraph, engram\./);
});

test("armario: what the worker asked for while it worked is a miss of the decider, and skills are learned the same way", () => {
	const requested = predictArmario({ words: ["docs", "react"], offer: ["context7"], harness: "pi", history: [record({ harness: "pi", words: ["docs"], offered: ["context7"], requested: ["context7"], brokered: true })] });
	assert.deepEqual(requested[0], { server: "context7", p: 0.4, evidence: 1, reason: "learned" });

	const read = record({ words: ["publicar"], brokered: true, readSkills: ["release"] });
	assert.deepEqual(chooseSkills(predictSkills({ words: ["publicar", "ahora"], skills: ["release", "notes"], harness: "opencode", history: [read] })), [], "one run is not enough");
	assert.deepEqual(chooseSkills(predictSkills({ words: ["publicar"], skills: ["release", "notes"], harness: "opencode", history: [read, read] })), ["release"]);
	assert.deepEqual(chooseSkills(predictSkills({ words: ["usa", "notes"], skills: ["release", "notes"], harness: "opencode", history: [] })), ["notes"], "a skill the need names is suggested");

	// Suggested and not read lowers it; a run without the armario says nothing about skills.
	const ignored = record({ words: ["publicar"], brokered: true, suggestedSkills: ["release"], readSkills: [] });
	assert.deepEqual(chooseSkills(predictSkills({ words: ["publicar"], skills: ["release"], harness: "opencode", history: [read, read, ignored] })), []);
	assert.deepEqual(chooseSkills(predictSkills({ words: ["publicar"], skills: ["release"], harness: "opencode", history: [read, read, { ...ignored, brokered: false }] })), ["release"]);
	// Skills keep the old active variant and the pooled one in shadow, as servers do.
	const split = ["uno", "dos", "tres"].map((word) => record({ words: [word], brokered: true, readSkills: ["release"] }));
	const skills = { words: ["uno", "dos", "tres"], skills: ["release"], harness: "opencode", history: split };
	assert.deepEqual(chooseSkills(predictSkills(skills)), []);
	assert.deepEqual(chooseSkills(predictSkillsShadow(skills)), ["release"]);
});

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "deepseek", effort: "max", role: "Trabajo", canWrite: true },
	{ slot: "explore-1", harness: "opencode", model: "flash", effort: "", role: "Exploración", canWrite: false },
];

test("armario in idu_do: the clean agent carries the armario tool, and what it asked for and what another CLI could not take are learned", async () => {
	const box = sandbox();
	try {
		const sent: { slot: string; resources?: readonly string[]; armario?: PodaArmarioTool }[] = [];
		let delivered: readonly string[] | undefined;
		const port: PodaAgentPort = {
			list: () => AGENTS,
			offer: () => ["codegraph", "context7", "engram"],
			brokerable: () => ["codegraph", "engram"],
			skills: () => ["release", "notes"],
			send: ({ slot, resources, armario }): PodaAgentCall => {
				sent.push({ slot, ...(resources ? { resources } : {}), ...(armario ? { armario } : {}) });
				// What the worker would ask the armario for while it works.
				if (armario) {
					mkdirSync(join(box.iduHome, "requests"), { recursive: true });
					writeFileSync(armario.logPath, ['{"at":"t","kind":"server","name":"engram","tool":"mem_search"}', '{"at":"t","kind":"skill","name":"release"}', "{broken"].join("\n"));
				}
				const reply: PodaAgentReply = { ok: true, text: "hecho", slot, harness: "opencode", model: "deepseek", sessionId: "s", durationMs: 1000, tokens: null, notes: [], logPath: "run.log", ...(delivered ? { delivered } : {}) };
				return { cancel: () => {}, done: Promise.resolve(reply) };
			},
		};
		const records: ArmarioRecord[] = [];
		let n = 0;
		const store: ArmarioStore = {
			history: () => records,
			record: (r) => void records.push(r),
			readLog: () => `{"type":"tool_use","part":{"tool":"codegraph_codegraph_explore"}}`,
			requestLog: () => join(box.iduHome, "requests", `${++n}.jsonl`),
			takeRequests: (path) => readArmarioRequests(path),
		};
		const options = { port, workingDir: box.project, clean: true, armario: store };

		const result = await callDelegateTool({ need: "usa codegraph y prepara la release", agent: "work-1" }, options);
		assert.equal(result.isError, undefined);
		assert.deepEqual(sent[0]!.resources, ["codegraph"]);
		assert.deepEqual(sent[0]!.armario && [sent[0]!.armario.harness, sent[0]!.armario.servers, sent[0]!.armario.suggested, sent[0]!.armario.readOnly], ["opencode", ["codegraph", "engram"], ["release"], false], "a URL server cannot be started, and what was handed over stays reachable if another CLI takes the run");
		assert.match(result.content[0]!.text, /\narmario: codegraph \(used\); asked while working: engram, skill release\n/);
		assert.deepEqual([records[0]!.brokered, records[0]!.requested, records[0]!.readSkills, records[0]!.suggestedSkills], [true, ["engram"], ["release"], ["release"]]);

		// An agent that reads gets a read-only armario.
		await callDelegateTool({ need: "mira algo", agent: "explore-1" }, options);
		assert.equal(sent[1]!.armario?.readOnly, true);

		// A CLI that takes no MCP server gets no armario tool.
		const cmdc: PodaAgentPort = { ...port, list: () => [...AGENTS, { slot: "work-2", harness: "commandcode", model: "d", effort: "", role: "Trabajo", canWrite: true }] };
		await callDelegateTool({ need: "algo", agent: "work-2" }, { ...options, port: cmdc });
		assert.equal(sent[2]!.armario, undefined);
		sent.splice(2, 1);

		// Another CLI took the run and could not take codegraph: it is not counted as handed over.
		delivered = [];
		const moved = await callDelegateTool({ need: "usa codegraph", agent: "work-1" }, options);
		assert.match(moved.content[0]!.text, /armario: nothing handed over; asked while working: engram, skill release; not available on opencode: codegraph/);
		assert.deepEqual(records[2]!.delivered, []);
	} finally {
		box.cleanup();
	}
});

test("armario tool: a skill folder that is a link out of its skills folder is not offered", () => {
	const box = sandbox();
	try {
		mkdirSync(join(box.root, "outside"), { recursive: true });
		writeFileSync(join(box.root, "outside", "SKILL.md"), "---\nname: outside\n---\nsecret");
		mkdirSync(join(box.project, ".agents", "skills"), { recursive: true });
		symlinkSync(join(box.root, "outside"), join(box.project, ".agents", "skills", "outside"), "junction");
		assert.deepEqual(listArmarioSkills(box.project, box.homeDir), []);
	} finally {
		box.cleanup();
	}
});

test("armario tool: a file that is a link out of the project is not read", async (t) => {
	const box = sandbox();
	try {
		writeFileSync(join(box.root, "secret.txt"), "outside");
		try {
			symlinkSync(join(box.root, "secret.txt"), join(box.project, "AGENTS.md"), "file");
		} catch {
			t.skip("this machine does not allow links");
			return;
		}
		const broker = new ArmarioBroker({ harness: "pi", homeDir: box.homeDir, workingDir: box.project, logPath: "", servers: [], suggested: [], readOnly: true }, () => null);
		const result = await broker.call({ instructions: true });
		assert.equal(result.isError, true);
		assert.doesNotMatch(result.content[0]!.text, /outside/);
	} finally {
		box.cleanup();
	}
});

test("armario tool: when the agent goes away, a request that never answers does not keep the armario or its server alive", async () => {
	const box = sandbox();
	const script = join(box.root, "fake-mcp.cjs");
	writeFileSync(script, FAKE_SERVER);
	try {
		const input = new PassThrough();
		const output = new PassThrough();
		let received = "";
		output.on("data", (chunk) => (received += chunk.toString()));
		const broker = new ArmarioBroker({ harness: "pi", homeDir: box.homeDir, workingDir: box.project, logPath: "", servers: ["fake"], suggested: [], readOnly: false }, () => ({ command: process.execPath, args: [script] }));
		const done = runArmarioBroker({ input, output, broker });
		input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "armario", arguments: { server: "fake" } } })}\n`);
		while (!received.includes('"id":1')) await new Promise((resume) => setTimeout(resume, 20));
		input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "armario", arguments: { server: "fake", tool: "hang" } } })}\n`);
		await new Promise((resume) => setTimeout(resume, 200));
		input.end();
		let timer: NodeJS.Timeout | undefined;
		const finished = await Promise.race([done.then(() => true), new Promise<boolean>((resume) => (timer = setTimeout(() => resume(false), 15_000)))]);
		clearTimeout(timer);
		assert.equal(finished, true);
		assert.match(received, /"id":2[\s\S]*could not do it/, "the hanging request is answered with an error");
	} finally {
		box.cleanup();
	}
});

test("armario: words that look like keys are not kept, and a tool name is not credited to two servers", () => {
	const words = needWords("usa la clave sk-abc123def456ghi789 y el hash 9f8e7d6c5b4a3f2e1d0c con tokenabc12345678901 en deploy");
	assert.deepEqual(words, ["usa", "clave", "hash", "deploy"]);

	const history = [record({ tools: { docs: ["search"] } })];
	const codex = attributeUse({ delivered: ["web", "docs"], harness: "codex", observed: { names: new Set(["search"]), servers: new Map([["web", new Set(["search"])]]) }, history });
	assert.deepEqual([codex.used, codex.unused], [["web"], ["docs"]], "where the CLI names the server, a learned name does not count");
	const pi = attributeUse({ delivered: ["web", "docs"], harness: "pi", observed: { names: new Set(["search"]), servers: new Map() }, history: [...history, record({ tools: { web: ["search"] } })] });
	assert.deepEqual(pi.used, [], "a name two delivered servers share proves neither");
	assert.deepEqual(pi.unknown, ["web", "docs"]);
});

test("armario in idu_do: a server it was given and called only through the armario counts as used", async () => {
	const box = sandbox();
	try {
		const port: PodaAgentPort = {
			list: () => AGENTS,
			offer: () => ["codegraph"],
			brokerable: () => ["codegraph"],
			send: ({ slot, armario }): PodaAgentCall => {
				mkdirSync(join(box.iduHome, "requests"), { recursive: true });
				if (armario) writeFileSync(armario.logPath, '{"at":"t","kind":"server","name":"codegraph","tool":"codegraph_explore"}\n');
				const reply: PodaAgentReply = { ok: true, text: "hecho", slot, harness: "opencode", model: "m", sessionId: "s", durationMs: 1000, tokens: null, notes: [], logPath: "run.log", delivered: ["codegraph"] };
				return { cancel: () => {}, done: Promise.resolve(reply) };
			},
		};
		const records: ArmarioRecord[] = [];
		const store: ArmarioStore = { history: () => records, record: (r) => void records.push(r), readLog: () => '{"tool":"bash"}', requestLog: () => join(box.iduHome, "requests", "1.jsonl"), takeRequests: (path) => readArmarioRequests(path) };
		const result = await callDelegateTool({ need: "usa codegraph", agent: "work-1" }, { port, workingDir: box.project, clean: true, armario: store });
		assert.match(result.content[0]!.text, /armario: codegraph \(used\)\n/);
		assert.deepEqual([records[0]!.used, records[0]!.requested], [["codegraph"], []]);
	} finally {
		box.cleanup();
	}
});
