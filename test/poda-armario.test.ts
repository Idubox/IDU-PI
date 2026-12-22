import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupWorkerCapsule, listWorkerMcpOffer, prepareWorkerCapsule } from "../src/worker-capsule.js";
import {
	attributeUse,
	chooseArmario,
	needWords,
	observeTools,
	predictArmario,
	predictArmarioShadow,
	readArmario,
	recordArmario,
	type ArmarioRecord,
} from "../src/poda/terminal/armario.js";
import { callDelegateTool, PODA_DO_TOOL, type ArmarioStore } from "../src/poda/terminal/delegate-server.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";

function sandbox(): { root: string; homeDir: string; iduHome: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "poda-armario-"));
	const homeDir = join(root, "home");
	const iduHome = join(root, "idu");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	return { root, homeDir, iduHome, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function record(partial: Partial<ArmarioRecord>): ArmarioRecord {
	return { at: "2026-12-19T00:00:00.000Z", slot: "work-1", harness: "opencode", words: [], offered: ["codegraph", "engram"], predicted: [], asked: [], delivered: [], used: [], unknown: [], tools: {}, ok: true, ...partial };
}

test("armario: the offer of each CLI is what its clean capsule can really receive, without idu-pi", () => {
	const box = sandbox();
	try {
		const server = { command: "node", args: ["x.js"] };
		mkdirSync(join(box.homeDir, ".pi", "agent"), { recursive: true });
		writeFileSync(join(box.homeDir, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { "idu-pi": server, codegraph: server, engram: server } }));
		mkdirSync(join(box.homeDir, ".config", "opencode"), { recursive: true });
		writeFileSync(join(box.homeDir, ".config", "opencode", "opencode.jsonc"), `{\n // comment\n "mcp": { "context7": { "url": "https://x" }, "timeout": 5, "servers": { "codegraph": { "command": ["node"] }, "idu-pi": { "command": ["node"] } } }\n}`);
		mkdirSync(join(box.homeDir, ".codex"), { recursive: true });
		writeFileSync(join(box.homeDir, ".codex", "config.toml"), `[mcp_servers.engram]\ncommand = "engram"\nargs = ["mcp"]\n\n[mcp_servers.idu-pi]\ncommand = "node"\n`);

		assert.deepEqual(listWorkerMcpOffer("pi", { homeDir: box.homeDir }), ["codegraph", "engram"]);
		assert.deepEqual(listWorkerMcpOffer("opencode", { homeDir: box.homeDir }), ["codegraph", "context7"]);
		assert.deepEqual(listWorkerMcpOffer("codex", { homeDir: box.homeDir }), ["engram"]);
		assert.deepEqual(listWorkerMcpOffer("cmdc", { homeDir: box.homeDir }), [], "Command Code cannot receive any");
		assert.deepEqual(listWorkerMcpOffer("claude", { homeDir: box.homeDir }), []);

		// What is offered is what the capsule resolves: nothing offered can fail as missing.
		for (const harness of ["pi", "opencode", "codex"]) {
			const offer = listWorkerMcpOffer(harness, { homeDir: box.homeDir });
			const capsule = prepareWorkerCapsule({ harness, runId: `offer-${harness}`, allowedMcps: offer, homeDir: box.homeDir, iduHome: box.iduHome });
			try {
				assert.deepEqual(capsule.manifest.missingMcps, [], harness);
				assert.deepEqual([...capsule.manifest.resolvedMcps].sort(), offer, harness);
			} finally {
				cleanupWorkerCapsule(capsule.capsuleDir, box.iduHome);
			}
		}
	} finally {
		box.cleanup();
	}
});

test("armario: the decider hands over what the need names, starts prudent, and learns from use and from what was asked", () => {
	assert.deepEqual(needWords("Usa CodeGraph para ver el impacto de la función, por favor"), ["usa", "codegraph", "ver", "impacto", "funcion", "favor"]);

	const offer = ["codegraph", "engram"];
	const named = predictArmario({ words: needWords("revisa con codegraph"), offer, harness: "opencode", history: [] });
	assert.deepEqual(named.map((p) => [p.server, p.p, p.reason]), [["codegraph", 1, "named"], ["engram", 0.25, "prior"]]);
	assert.deepEqual(chooseArmario(named, []), { predicted: ["codegraph"], delivered: ["codegraph"] });

	// Two runs on the same kind of need used engram: one word in common is enough to hand it over (3 of 6).
	const used = [record({ words: ["decision", "anterior"], delivered: ["engram"], used: ["engram"] }), record({ words: ["decision"], delivered: [], asked: ["engram"] })];
	const learned = predictArmario({ words: ["que", "decision", "tomamos"], offer, harness: "opencode", history: used });
	assert.deepEqual(learned.find((p) => p.server === "engram"), { server: "engram", p: 0.5, evidence: 2, reason: "learned" });
	assert.deepEqual(chooseArmario(learned, []).delivered, ["engram"]);

	// Handed over and not used, twice: it goes back below the line.
	const unused = [...used, record({ words: ["decision"], delivered: ["engram"] }), record({ words: ["decision"], delivered: ["engram"] })];
	assert.ok(predictArmario({ words: ["decision"], offer, harness: "opencode", history: unused }).find((p) => p.server === "engram")!.p < 0.5);

	// A use nobody could see teaches nothing, and a server that was not on offer says nothing about it.
	const blind = [record({ words: ["decision"], delivered: ["engram"], unknown: ["engram"] }), record({ words: ["decision"], offered: ["codegraph"], delivered: [], used: [] })];
	assert.equal(predictArmario({ words: ["decision"], offer, harness: "opencode", history: blind }).find((p) => p.server === "engram")!.reason, "prior");

	// What the orchestrator asks for is added after the predicted ones, without repeats.
	assert.deepEqual(chooseArmario(named, ["CodeGraph", "engram"]).delivered, ["codegraph", "engram"]);
});

test("armario: the strongest word stays active and the pooled variant is only the shadow", () => {
	const offer = ["codegraph", "engram"];
	// Three runs with a different word each: no single word was seen twice, but the pooled shadow sees three uses.
	const split = ["alpha", "beta", "gamma"].map((word) => record({ words: [word], delivered: ["engram"], used: ["engram"] }));
	const params = { words: ["alpha", "beta", "gamma"], offer, harness: "opencode", history: split };
	const active = predictArmario(params);
	const shadow = predictArmarioShadow(params);
	assert.deepEqual(active.find((prediction) => prediction.server === "engram"), { server: "engram", p: 0.4, evidence: 1, reason: "learned" });
	assert.deepEqual(shadow.find((prediction) => prediction.server === "engram"), { server: "engram", p: 4 / 7, evidence: 3, reason: "learned" });
	assert.deepEqual(chooseArmario(active, []).delivered, []);
	assert.deepEqual(chooseArmario(shadow, []).delivered, ["engram"]);
	// The old variant still activates with two runs: each word pooled by word.
	const two = [record({ words: ["decision"], delivered: ["engram"], used: ["engram"] }), record({ words: ["decision"], delivered: [], asked: ["engram"] })];
	assert.equal(predictArmario({ words: ["decision"], offer, harness: "opencode", history: two }).find((prediction) => prediction.server === "engram")!.reason, "learned");
	assert.equal(predictArmarioShadow({ words: ["decision"], offer, harness: "opencode", history: two }).find((prediction) => prediction.server === "engram")!.reason, "prior");
});

test("armario: a frequent common word does not drag a server in, many unknowns do not deliver it, and naming it does", () => {
	const offer = ["codegraph", "engram"];
	// A very common word shared with many runs, only two of which used engram, stays below the line.
	const common = [
		...Array.from({ length: 2 }, () => record({ words: ["revisa", "codigo"], delivered: ["engram"], used: ["engram"] })),
		...Array.from({ length: 10 }, () => record({ words: ["revisa", "codigo"], delivered: ["engram"] })),
	];
	const dragged = predictArmario({ words: ["revisa"], offer, harness: "opencode", history: common }).find((p) => p.server === "engram")!;
	assert.ok(dragged.p < 0.5);
	assert.deepEqual(chooseArmario(predictArmario({ words: ["revisa"], offer, harness: "opencode", history: common }), []).delivered, []);

	// Delivered with use unknown, many times: it teaches nothing and is not delivered.
	const unknown = Array.from({ length: 8 }, () => record({ words: ["revisa"], delivered: ["engram"], unknown: ["engram"] }));
	const blind = predictArmario({ words: ["revisa"], offer, harness: "opencode", history: unknown }).find((p) => p.server === "engram")!;
	assert.deepEqual([blind.p, blind.evidence, blind.reason], [0.25, 0, "prior"]);
	assert.deepEqual(chooseArmario(predictArmario({ words: ["revisa"], offer, harness: "opencode", history: unknown }), []).delivered, []);

	// Naming the server delivers it even with no history.
	const named = predictArmario({ words: needWords("usa engram para recordar"), offer, harness: "opencode", history: [] });
	assert.deepEqual(named.find((p) => p.server === "engram"), { server: "engram", p: 1, evidence: 0, reason: "named" });
	assert.deepEqual(chooseArmario(named, []).delivered, ["engram"]);
});

test("armario: the log of each CLI tells which delivered servers were called, and Pi is read with what other runs taught", () => {
	const codex = observeTools(`{"type":"item.completed","item":{"type":"mcp_tool_call","server":"engram","tool":"mem_search","arguments":{}}}\n{"type":"tool_call","tool":"exec"}`);
	assert.deepEqual(attributeUse({ delivered: ["engram", "codegraph"], harness: "codex", observed: codex, history: [] }), { used: ["engram"], unused: ["codegraph"], unknown: [], tools: { engram: ["mem_search"] } });

	const opencode = observeTools(`{"type":"tool_use","part":{"tool":"codegraph_codegraph_explore"}}\n{"type":"tool_use","part":{"tool":"read"}}`);
	const fromOpenCode = attributeUse({ delivered: ["codegraph", "engram"], harness: "opencode", observed: opencode, history: [] });
	assert.deepEqual(fromOpenCode, { used: ["codegraph"], unused: ["engram"], unknown: [], tools: { codegraph: ["codegraph_explore"] } });

	// Pi shows bare names. A tool another run tied to its server counts; a foreign one nobody knows leaves it unknown.
	const history = [record({ tools: fromOpenCode.tools })];
	const pi = observeTools(`{"type":"tool_execution_start","toolName":"codegraph_explore"}\n{"type":"tool_execution_start","toolName":"mem_search"}\n{"toolName":"bash"}`);
	assert.deepEqual(attributeUse({ delivered: ["codegraph", "engram"], harness: "pi", observed: pi, history }), { used: ["codegraph"], unused: [], unknown: ["engram"], tools: { codegraph: ["codegraph_explore"] } });
	// Only its own tools: nothing delivered was called.
	assert.deepEqual(attributeUse({ delivered: ["engram"], harness: "pi", observed: observeTools(`{"toolName":"read"}{"toolName":"bash"}`), history: [] }).unused, ["engram"]);
	// No tool at all, or no log: it cannot be told.
	assert.deepEqual(attributeUse({ delivered: ["engram"], harness: "opencode", observed: observeTools(""), history: [] }).unknown, ["engram"]);
	// Claude prefixes with mcp__server__.
	const claude = observeTools(`{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"mcp__engram__mem_search","input":{}}]}}`);
	assert.deepEqual(attributeUse({ delivered: ["engram"], harness: "claude", observed: claude, history: [] }).used, ["engram"]);
});

test("armario: the record is appended a line at a time and a broken line does not blind the decider", () => {
	const box = sandbox();
	try {
		const path = join(box.iduHome, "poda", "armario.jsonl");
		assert.deepEqual(readArmario(path), []);
		recordArmario(record({ words: ["viejo"] }), path);
		recordArmario(record({ words: ["uno"], shadow: { delivered: ["engram"], skills: ["release"] } }), path);
		appendFileSync(path, "{no es json\n{\"slot\":\"x\"}\n");
		recordArmario(record({ words: ["dos"] }), path);
		const read = readArmario(path);
		assert.deepEqual(read.map((r) => r.words), [["viejo"], ["uno"], ["dos"]]);
		assert.equal(read[0]!.shadow, undefined, "an old record without the shadow field is still read");
		assert.deepEqual(read[1]!.shadow, { delivered: ["engram"], skills: ["release"] });
	} finally {
		box.cleanup();
	}
});

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "deepseek", effort: "max", role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "commandcode", model: "deepseek", effort: "high", role: "Trabajo", canWrite: true },
];

function armarioPort(sent: { slot: string; resources?: readonly string[] }[], log: string): { port: PodaAgentPort; store: ArmarioStore & { records: ArmarioRecord[] } } {
	const records: ArmarioRecord[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		offer: (harness) => (harness === "opencode" ? ["codegraph", "engram"] : []),
		send: ({ slot, resources }): PodaAgentCall => {
			sent.push({ slot, ...(resources ? { resources } : {}) });
			const reply: PodaAgentReply = { ok: true, text: "hecho", slot, harness: "opencode", model: "deepseek", sessionId: "s", durationMs: 2000, tokens: null, notes: [], logPath: "run.log" };
			return { cancel: () => {}, done: Promise.resolve(reply) };
		},
	};
	const store = { records, history: () => records, record: (r: ArmarioRecord) => void records.push(r), readLog: (path: string) => (path === "run.log" ? log : "") };
	return { port, store };
}

test("armario in idu_do: it hands over what it predicts, takes what the orchestrator asks for, says what was used and learns", async () => {
	assert.deepEqual(Object.keys(PODA_DO_TOOL.inputSchema.properties), ["look", "need", "agent", "files", "resources", "skills", "context", "maxSeconds", "action", "run", "edit", "armario"]);
	assert.ok(PODA_DO_TOOL.description.length < 650);
	const sent: { slot: string; resources?: readonly string[] }[] = [];
	const { port, store } = armarioPort(sent, `{"type":"tool_use","part":{"tool":"codegraph_codegraph_explore"}}`);
	const options = { port, workingDir: "C:/proyecto", clean: true, armario: store };

	const list = await callDelegateTool({}, options);
	assert.match(list.content[0]!.text, /Resources each CLI can get[\s\S]*commandcode\s+none\nopencode\s+codegraph, engram/);

	const named = await callDelegateTool({ need: "usa codegraph para medir el impacto", agent: "work-1" }, options);
	assert.equal(named.isError, undefined);
	assert.deepEqual(sent[0], { slot: "work-1", resources: ["codegraph"] });
	assert.match(named.content[0]!.text, /^work-1 \(opencode · deepseek\) · 2 s\narmario: codegraph \(used\)\naudit: tools: codegraph_codegraph_explore\n\nhecho$/);
	assert.deepEqual([store.records[0]!.predicted, store.records[0]!.used, store.records[0]!.tools], [["codegraph"], ["codegraph"], { codegraph: ["codegraph_explore"] }]);
	assert.deepEqual(store.records[0]!.shadow, { delivered: ["codegraph"], skills: [] });

	// Asked for and not predicted: it is handed over, and the miss is written so the next prediction includes it.
	await callDelegateTool({ need: "recuerda la decision", agent: "work-1", resources: ["Engram"] }, options);
	assert.deepEqual(sent[1], { slot: "work-1", resources: ["engram"] });
	assert.deepEqual([store.records[1]!.asked, store.records[1]!.used, store.records[1]!.delivered], [["engram"], [], ["engram"]]);

	// Nothing predicted and nothing asked: the agent goes out clean and nothing is written.
	const plain = await callDelegateTool({ need: "suma dos numeros", agent: "work-1" }, options);
	assert.deepEqual(sent[2], { slot: "work-1" });
	assert.doesNotMatch(plain.content[0]!.text, /armario/);
	assert.equal(store.records.length, 2);

	// What cannot be given is refused before anything starts.
	const before = sent.length;
	for (const bad of [
		{ need: "x", agent: "work-1", resources: ["playwright"] },
		{ need: "x", agent: "work-2", resources: ["engram"] },
		{ need: "x", agent: "work-1", resources: "engram" },
		{ need: "x", agent: "work-1", resources: [""] },
	]) {
		const result = await callDelegateTool(bad, options);
		assert.equal(result.isError, true, JSON.stringify(bad));
	}
	assert.match((await callDelegateTool({ need: "x", agent: "work-1", resources: ["playwright"] }, options)).content[0]!.text, /cannot get playwright\. It can get: codegraph, engram/);
	assert.equal((await callDelegateTool({ need: "x", agent: "work-1", resources: ["engram"] }, { ...options, clean: false })).isError, true, "an agent that is not clean already has its own");
	assert.equal(sent.length, before);
});

test("armario in idu_do: a run that failed only teaches what it did call", async () => {
	const sent: { slot: string; resources?: readonly string[] }[] = [];
	const { port, store } = armarioPort(sent, "");
	const failing: PodaAgentPort = {
		...port,
		send: (params) => {
			const call = port.send(params);
			return { cancel: call.cancel, done: call.done.then((reply) => ({ ...reply, ok: false, text: "se cortó" })) };
		},
	};
	const result = await callDelegateTool({ need: "x", agent: "work-1", resources: ["engram"] }, { port: failing, workingDir: "C:/p", clean: true, armario: store });
	assert.equal(result.isError, true);
	assert.deepEqual([store.records[0]!.unknown, store.records[0]!.used, store.records[0]!.ok], [["engram"], [], false]);
	assert.match(result.content[0]!.text, /armario: engram \(use unknown\)/);
});

test("PODA terminal: the tokens of a reply include reasoning where the CLI keeps it apart from its output", async () => {
	const { podaReplyTokens } = await import("../src/poda/terminal/agents.js");
	const tokens = (harness: string, mode?: "inclusive_in_output" | "additive_disjoint" | "unknown") => ({
		harness,
		captured: true,
		reportedCostUsd: null,
		...(mode ? { reasoningAccountingMode: mode } : {}),
		tokens: { inputTokens: 1000, outputTokens: 706, reasoningTokens: 174, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null },
	});
	// Measured in the benchmark of 2026-12-19: OpenCode wrote 706 visible tokens and 174 of reasoning, 880 in all.
	assert.deepEqual(podaReplyTokens(tokens("opencode") as never), { input: 1000, output: 880 });
	assert.deepEqual(podaReplyTokens(tokens("pi", "additive_disjoint") as never), { input: 1000, output: 880 });
	assert.deepEqual(podaReplyTokens(tokens("codex", "inclusive_in_output") as never), { input: 1000, output: 706 });
	assert.deepEqual(podaReplyTokens(tokens("pi", "unknown") as never), { input: 1000, output: 706 });
	assert.equal(podaReplyTokens(undefined), null);
	assert.equal(podaReplyTokens({ ...tokens("opencode"), captured: false } as never), null);
});
