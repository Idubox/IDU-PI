import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PodaAgentCall, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, podaDoTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import { asksAboutConversations, recallScore, recallText, wantsRecall } from "../src/poda/terminal/recall.js";

test("recall: a request about earlier work is told apart by its words, without a model", () => {
	for (const request of [
		"podemos retomar lo que estabamos haciendo en la seccion anterior",
		"¿En qué quedamos ayer?",
		"te acuerdas del basurero?",
		"pick up where we left off",
		"¿Qué estábamos haciendo?",
		"¿Qué quedó pendiente?",
		"What did we do yesterday?",
		"Resume our previous conversation",
	])
		assert.ok(wantsRecall(request) && asksAboutConversations(request), request);
	for (const request of ["hazme un resumen del README", "arregla el bug del login", "necesito el apk en mi telefono", "lo anterior al commit no importa", "Implementar retomar descarga"]) assert.equal(wantsRecall(request), false, request);
	assert.ok(wantsRecall("sigamos con lo pendiente de antes") && !asksAboutConversations("sigamos con lo pendiente de antes"), "words alone add the memory to a listing, and stop no agent");
	// Tasks that use the words of the past: the memory may come with a listing, but they never stop an agent.
	for (const request of ["Corrige el estado pendiente antes de guardar", "Continue processing pending payments"]) assert.equal(asksAboutConversations(request), false, request);
	assert.equal(recallScore("pretomate"), 0, "a cue counts only at the start of a word");
});

test("recall: PODA's record of earlier conversations, newest first, without the one going on, cut to a size", () => {
	const at = (minute: number) => `2026-12-19T09:${String(minute).padStart(2, "0")}:00.000Z`;
	const sessions = [
		{ cli: "opencode", id: "ses_now", title: "podemos retomar", modifiedAt: at(40), messages: [{ role: "user" as const, text: "podemos retomar" }] },
		{ cli: "opencode", id: "ses_old", title: "resolvamos lo pendiente y el apk", modifiedAt: at(20), messages: [{ role: "user" as const, text: "resolvamos lo que queda pendiente y el basurero de la burbuja" }, { role: "assistant" as const, text: "x".repeat(5_000) }] },
		{ cli: "claude", id: "s1", title: "vacía", modifiedAt: at(10), messages: [] },
	];
	const text = recallText(sessions, { cli: "opencode", id: "ses_now" })!;
	assert.match(text, /## resolvamos lo pendiente y el apk · opencode · 2026-12-19 09:20\nUser: resolvamos lo que queda pendiente y el basurero de la burbuja\nAnswer: x+…/);
	assert.doesNotMatch(text, /ses_now|vacía/, "the conversation going on and an empty one are left out");
	assert.ok(text.length < 2_000, "a long answer is cut");
	assert.equal(recallText([sessions[0]!], { cli: "opencode", id: "ses_now" }), null, "nothing earlier: nothing to say");
});

const AGENTS = [
	{ slot: "explore-1", harness: "opencode", model: "m", effort: "", role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "m", effort: "", role: "Trabajo", canWrite: true },
];

function setup(): { dir: string; options: DelegateToolOptions; sent: string[] } {
	const dir = mkdtempSync(join(tmpdir(), "poda-recall-"));
	const memory = filePodaProjectMemory(join(dir, "proyecto"), dir);
	memory.record("opencode", "ses_old", "resolvamos lo pendiente y el basurero de la burbuja", "Pide /escritura y lo hago.");
	const sent: string[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ text }): PodaAgentCall => {
			sent.push(text);
			const reply: PodaAgentReply = { ok: true, text: "mirado", slot: "explore-1", harness: "opencode", model: "m", sessionId: "s", durationMs: 1, tokens: null, notes: [], logPath: "", delivered: [] };
			return { cancel: () => {}, done: Promise.resolve(reply) };
		},
	};
	const options: DelegateToolOptions = { port, workingDir: join(dir, "proyecto"), clean: false, memory: { recent: () => memory.recent!(), current: { cli: "opencode", id: "ses_new" } }, recalled: { at: null, needs: new Map<string, number>() } };
	return { dir, options, sent };
}

test("idu_do: asked without an agent about earlier work, it gives what PODA remembers at once", async () => {
	const { dir, options, sent } = setup();
	try {
		const listed = (await callDelegateTool({ need: "retomar lo que estábamos haciendo" }, options)).content[0]!.text;
		assert.match(listed, /What PODA remembers of earlier conversations[\s\S]*User: resolvamos lo pendiente y el basurero de la burbuja\nAnswer: Pide \/escritura y lo hago\./);
		assert.doesNotMatch(listed, /Agents \(slot/, "a need without an agent now gives predictions, not the whole table");
		const plain = (await callDelegateTool({}, options)).content[0]!.text;
		assert.doesNotMatch(plain, /remembers/, "a listing without a request about the past stays short");
		assert.deepEqual(sent, []);
		// A project with nothing to remember says so: silence sent orchestrators to look for it everywhere else.
		const empty = { ...options, memory: { recent: () => [], current: options.memory!.current } };
		assert.match((await callDelegateTool({ need: "¿dónde quedamos?" }, empty)).content[0]!.text, /no earlier conversation of this project: there is nothing to recover/);
		assert.doesNotMatch((await callDelegateTool({ need: "corrige el botón" }, empty)).content[0]!.text, /nothing to recover/);
		assert.match(podaDoTool({ workingDir: "C:/p" }).description, /the listing gives what PODA remembers/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("idu_do: explorers sent to find out what was done get the memory instead, once a turn, and start nothing", async () => {
	const { dir, options, sent } = setup();
	try {
		// Sent together, as an orchestrator does, two of them alike.
		const results = await Promise.all([
			callDelegateTool({ need: "Averigua qué estábamos haciendo en la sesión anterior", agent: "explore" }, options),
			callDelegateTool({ need: "Averigua qué estábamos haciendo en la sesión anterior", agent: "explore-1" }, options),
			callDelegateTool({ need: "Revisa la memoria: ¿en qué quedamos la última sesión?", agent: "explore-1" }, options),
		]);
		for (const result of results) assert.match(result.content[0]!.text, /basurero de la burbuja[\s\S]*No agent was started/);
		assert.deepEqual(sent, [], "no agent spent minutes on what PODA had");
		options.recalled!.needs!.set("Averigua qué estábamos haciendo en la sesión anterior", Date.now() - 10_000);
		await callDelegateTool({ need: "Averigua qué estábamos haciendo en la sesión anterior", agent: "explore" }, options);
		assert.equal(sent.length, 1, "the same request sent again goes to the agent");
		await callDelegateTool({ need: "mira el estado del proyecto", agent: "explore-1" }, options);
		assert.equal(sent.length, 2, "a request about something else goes to the agent");
		await callDelegateTool({ need: "termina lo que estabamos haciendo en la sesión anterior: el basurero", agent: "work" }, options);
		assert.equal(sent.length, 3, "an agent that writes always goes: it has work to do");
		options.recalled!.at = Date.now() - 60_000;
		await callDelegateTool({ need: "revisa en el código lo pendiente de la sesión anterior", agent: "explore-1" }, options);
		assert.equal(sent.length, 4, "after the memory was read, a new request goes to the agent");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
