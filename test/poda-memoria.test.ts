import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ArmarioBroker } from "../src/poda/terminal/armario-broker.js";
import { MEMORIA_PI_TOOLS, MEMORIA_SERVER, MEMORIA_TOOL_NAMES, memoriaAvailable, memoriaLaunch, withMemoria } from "../src/poda/memory/memoria-launch.js";
import { PODA_ID_BASE, getObservation, importFromEngram, memoriaContext, memoriaStats, openMemoria, searchMemoria, searchPrompts } from "../src/poda/memory/memoria.js";
import { MEMORIA_TOOLS, MEMORIA_WRITE_TOOLS, MemoriaTools, parseMemoriaArgs, runMemoriaCli } from "../src/poda/memory/memoria-server.js";

function sandbox(): { root: string; homeDir: string; iduHome: string; engram: string; project: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "poda-memoria-"));
	const homeDir = join(root, "home");
	const iduHome = join(root, "idu");
	// A folder outside any repository: its name is its project.
	const project = join(root, "idu-pi");
	for (const dir of [join(homeDir, ".engram"), iduHome, project]) mkdirSync(dir, { recursive: true });
	return { root, homeDir, iduHome, engram: join(homeDir, ".engram", "engram.db"), project, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** An Engram with the columns memoria copies, and one it does not know; `scope` and `pinned` are missing on purpose. */
function fakeEngram(path: string): DatabaseSync {
	const db = new DatabaseSync(path);
	db.exec(`
		create table observations (id integer primary key, sync_id text, session_id text, type text, title text, content text, tool_name text, project text, topic_key text, revision_count integer, created_at text, updated_at text, deleted_at text, embedding blob);
		create table sessions (id text primary key, project text, directory text, started_at text, ended_at text, summary text);
		create table user_prompts (id integer primary key, sync_id text, session_id text, content text, project text, created_at text);
		create table memory_relations (id integer primary key, sync_id text, source_id text, target_id text, relation text, reason text, confidence real, judgment_status text, created_at text, updated_at text);
	`);
	const add = db.prepare("insert into observations (id, sync_id, session_id, type, title, content, project, topic_key, created_at, updated_at, deleted_at) values (?, ?, 's1', ?, ?, ?, ?, ?, ?, ?, ?)");
	add.run(1, "obs-1", "decision", "Decisión del armario", "El agente pide recursos mientras trabaja y el sistema aprende.", "idu-pi", "poda/armario", "2026-12-19 10:00:00", "2026-12-19 10:00:00", null);
	add.run(2, "obs-2", "bugfix", "Codex cancela herramientas", "Codex exec cancela una llamada MCP que espera aprobación.", "idu-pi", null, "2026-12-19 11:00:00", "2026-12-19 11:00:00", null);
	add.run(3, "obs-3", "decision", "Armario borrado", "Una memoria borrada no aparece.", "idu-pi", null, "2026-12-19 12:00:00", "2026-12-19 12:00:00", "2026-12-19 12:30:00");
	add.run(4, "obs-4", "discovery", "Armario de otro proyecto", "Otro proyecto también tiene armario.", "otro", null, "2026-12-19 13:00:00", "2026-12-19 13:00:00", null);
	db.prepare("insert into sessions values (?, ?, ?, ?, ?, ?)").run("s1", "idu-pi", "C:/x", "2026-12-19 09:00:00", "2026-12-19 14:00:00", "Cerramos el hito uno.");
	db.prepare("insert into user_prompts values (?, ?, ?, ?, ?, ?)").run(1, "p-1", "s1", "pasamos al hito dos con su propio engram", "idu-pi", "2026-12-19 09:30:00");
	db.prepare("insert into memory_relations values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(1, "rel-1", "obs-2", "obs-1", "related", "same topic", 0.9, "judged", "2026-12-19 11:00:00", "2026-12-19 11:00:00");
	return db;
}

test("memoria copies Engram, keeps its ids, and copies again only what changed", () => {
	const box = sandbox();
	const engram = fakeEngram(box.engram);
	const memoria = openMemoria(join(box.iduHome, "poda", "memoria.db"));
	try {
		assert.deepEqual(importFromEngram(memoria, box.engram), { observations: 4, sessions: 1, prompts: 1, relations: 1 });
		assert.equal(getObservation(memoria, 2)?.title, "Codex cancela herramientas", "Engram's ids mean the same here");
		assert.equal(getObservation(memoria, 1)?.pinned, 0, "a column Engram lacks takes its default");
		assert.equal(getObservation(memoria, 3), null, "a deleted memory is not served");

		// Words without their accents, and parts of words, find the memory: trigrams like Engram.
		assert.deepEqual(searchMemoria(memoria, { query: "decision armario", project: "idu-pi" }).map((row) => row.id), [1]);
		assert.deepEqual(searchMemoria(memoria, { query: "aprobacion", project: "idu-pi" }).map((row) => row.id), [2]);
		assert.deepEqual(searchMemoria(memoria, { query: "armario" }).map((row) => row.id).sort(), [1, 4], "without a project, every project; never the deleted one");
		assert.deepEqual(searchMemoria(memoria, { query: "armario cancela" , project: "idu-pi" }).map((row) => row.id).sort(), [1, 2], "no memory has every word: any word");
		// Words too short for trigrams are looked for inside the text.
		assert.deepEqual(searchMemoria(memoria, { query: "el", project: "idu-pi" }).map((row) => row.id).sort(), [1, 2]);
		assert.deepEqual(searchMemoria(memoria, { query: "zq" }), []);
		assert.equal(searchPrompts(memoria, "hito dos", "idu-pi")[0]?.id, 1);
		assert.equal(memoriaContext(memoria, "idu-pi").sessions[0]?.summary, "Cerramos el hito uno.");

		// Nothing changed: nothing copied.
		assert.deepEqual(importFromEngram(memoria, box.engram), { observations: 0, sessions: 0, prompts: 0, relations: 0 });

		// An edit, a delete, a new memory and a new prompt in Engram: only they are copied.
		engram.prepare("update observations set content = ?, updated_at = ? where id = 2").run("Codex pide aprobación interactiva.", "2026-12-19 15:00:00");
		engram.prepare("update observations set deleted_at = ?, updated_at = ? where id = 4").run("2026-12-19 15:01:00", "2026-12-19 15:01:00");
		engram.prepare("insert into observations (id, sync_id, type, title, content, project, created_at, updated_at) values (5, 'obs-5', 'decision', 'Memoria propia', 'PODA tiene su memoria.', 'idu-pi', '2026-12-19 15:02:00', '2026-12-19 15:02:00')").run();
		engram.prepare("insert into user_prompts values (2, 'p-2', 's1', 'segunda pregunta', 'idu-pi', '2026-12-19 15:03:00')").run();
		assert.deepEqual(importFromEngram(memoria, box.engram), { observations: 3, sessions: 0, prompts: 1, relations: 0 });
		assert.match(getObservation(memoria, 2)?.content ?? "", /interactiva/);
		assert.deepEqual(searchMemoria(memoria, { query: "llamada" }), [], "the search follows the edit: the old words are gone");
		assert.equal(getObservation(memoria, 4), null, "a memory deleted in Engram stops being served");
		assert.deepEqual(searchMemoria(memoria, { query: "memoria propia" }).map((row) => row.id), [5]);
		assert.equal(memoriaStats(memoria).observations, 3);

		// A change in the same second as the last copy is not lost.
		engram.prepare("update observations set content = ?, revision_count = 2 where id = 5").run("PODA tiene su memoria, editada en el mismo segundo.");
		assert.equal(importFromEngram(memoria, box.engram).observations, 1);
		assert.match(getObservation(memoria, 5)?.content ?? "", /mismo segundo/);

		// A change without the fraction of a second, after one with it in the same second, is read too.
		engram.prepare("update observations set updated_at = ? where id = 5").run("2026-12-19 15:02:00.500");
		importFromEngram(memoria, box.engram);
		engram.prepare("update observations set content = ?, updated_at = ? where id = 5").run("Segunda edición.", "2026-12-19 15:02:00");
		assert.equal(importFromEngram(memoria, box.engram).observations, 1);
		assert.match(getObservation(memoria, 5)?.content ?? "", /Segunda edición/);

		// What Engram removes for good is removed here.
		engram.prepare("delete from observations where id = 1").run();
		engram.prepare("delete from user_prompts where id = 2").run();
		assert.equal(importFromEngram(memoria, box.engram).removed, 2);
		assert.equal(getObservation(memoria, 1), null);
		assert.deepEqual(searchMemoria(memoria, { query: "recursos" }), []);
		assert.deepEqual(searchPrompts(memoria, "segunda pregunta"), []);

		// % and _ are text, and a limit below one is one.
		assert.deepEqual(searchMemoria(memoria, { query: "%" }), []);
		assert.equal(searchMemoria(memoria, { query: "od", limit: -5 }).length, 1);
		assert.equal(memoriaContext(memoria, "idu-pi", -1).observations.length, 2);
	} finally {
		engram.close();
		memoria.close();
		box.cleanup();
	}
});

test("memoria without an Engram copies nothing and still serves", () => {
	const box = sandbox();
	const memoria = openMemoria(join(box.iduHome, "poda", "memoria.db"));
	try {
		assert.deepEqual(importFromEngram(memoria, join(box.homeDir, "none.db")), { observations: 0, sessions: 0, prompts: 0, relations: 0 });
		const tools = new MemoriaTools(memoria, box.project);
		assert.match(tools.call("mem_search", { query: "algo" }).content[0]!.text, /No memories match "algo" in idu-pi/);
		assert.equal(tools.call("mem_get_observation", { id: 99 }).isError, true);
		assert.equal(tools.call("mem_search", {}).isError, true);
		assert.equal(tools.call("mem_save", { title: "x", content: "y" }).isError, true, "memoria only reads for now");
	} finally {
		memoria.close();
		box.cleanup();
	}
});

test("an agent sees only its own project's memories and prompts", () => {
	const box = sandbox();
	fakeEngram(box.engram).close();
	const memoria = openMemoria(join(box.iduHome, "poda", "memoria.db"));
	try {
		const tools = new MemoriaTools(memoria, box.project, () => void importFromEngram(memoria, box.engram));
		const found = tools.call("mem_search", { query: "armario", project: "otro" }).content[0]!.text;
		assert.match(found, /\[1\]/);
		assert.doesNotMatch(found, /\[4\]/, "another project's memory is not served, even when asked for");
		assert.equal(tools.call("mem_get_observation", { id: 4 }).isError, true, "nor by its id");
		assert.match(tools.call("mem_get_observation", { id: 1 }).content[0]!.text, /Decisión del armario/);
		assert.match(tools.call("mem_stats", {}).content[0]!.text, /"project":"idu-pi","observations":2/);
		assert.equal(tools.call("mem_list_projects", {}).isError, true, "the projects are not listed");
		assert.deepEqual(JSON.parse(tools.call("mem_current_project", {}).content[0]!.text).project, "idu-pi");
		assert.deepEqual(searchMemoria(memoria, { query: "armario", project: "" }), [], "an empty project is a project with nothing, not every project");
	} finally {
		memoria.close();
		box.cleanup();
	}
});

test("a copy that fails is tried again, and an empty answer says why", () => {
	const box = sandbox();
	const memoria = openMemoria(join(box.iduHome, "poda", "memoria.db"));
	try {
		let tries = 0;
		const tools = new MemoriaTools(memoria, box.project, () => {
			tries++;
			throw new Error("database is locked");
		});
		const first = tools.call("mem_search", { query: "armario" });
		assert.equal(first.isError, true);
		assert.match(first.content[0]!.text, /could not copy from Engram[\s\S]*database is locked/);
		for (let call = 0; call < 5; call++) tools.call("mem_search", { query: "armario" });
		assert.equal(tries, 3, "a few tries, not one per call");
		assert.match(tools.call("mem_stats", {}).content[0]!.text, /copyError/);
		assert.equal(tools.call("mem_context", {}).isError, true, "an empty context after a failed copy says so");
	} finally {
		memoria.close();
		box.cleanup();
	}
});

test("memoria's tools have Engram's names and only read", () => {
	assert.deepEqual(MEMORIA_TOOLS.map((tool) => tool.name), [...MEMORIA_TOOL_NAMES]);
	assert.ok(MEMORIA_TOOLS.every((tool) => tool.annotations.readOnlyHint === true));
	assert.ok(MEMORIA_PI_TOOLS.includes("mem_search") && MEMORIA_PI_TOOLS.includes("memoria_mem_search"));
});

test("memoria takes Engram's place in what a CLI can get, only when there is one", () => {
	assert.deepEqual(withMemoria(["codegraph", "Engram", "playwright"], true), ["codegraph", "playwright", MEMORIA_SERVER]);
	assert.deepEqual(withMemoria(["codegraph", "engram"], false), ["codegraph", "engram"]);
	assert.deepEqual(withMemoria(["memoria"], true), [MEMORIA_SERVER], "never listed twice");
	const box = sandbox();
	try {
		assert.equal(memoriaAvailable(box.iduHome, join(box.root, "nobody")), false);
		assert.equal(memoriaAvailable(box.iduHome, box.homeDir), false, "an .engram folder without its file is not an Engram");
		fakeEngram(box.engram).close();
		assert.equal(memoriaAvailable(box.iduHome, box.homeDir), true);
	} finally {
		box.cleanup();
	}
	const launch = memoriaLaunch("C:/project");
	assert.equal(launch.command, process.execPath);
	assert.match(launch.args[0]!, /memoria-server\.js$/);
	assert.deepEqual(launch.args.slice(1), ["--cwd", "C:/project"]);
});

/** Speaks MCP with a server process: one request at a time, one JSON line each. */
function mcpClient(child: ReturnType<typeof spawn>): { request: (method: string, params?: object) => Promise<Record<string, unknown>> } {
	let buffer = "";
	const waiting = new Map<number, (message: Record<string, unknown>) => void>();
	child.stdout!.setEncoding("utf8");
	child.stdout!.on("data", (chunk: string) => {
		buffer += chunk;
		for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
			const message = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
			buffer = buffer.slice(newline + 1);
			waiting.get(message.id as number)?.(message);
		}
	});
	let next = 0;
	return {
		request: (method, params) =>
			new Promise((answer) => {
				const id = ++next;
				waiting.set(id, answer);
				child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
			}),
	};
}

test("memoria serves MCP over stdio, copying from Engram before its first answer", async () => {
	const box = sandbox();
	fakeEngram(box.engram).close();
	const launch = memoriaLaunch(box.project);
	const child = spawn(launch.command, launch.args, { env: { ...process.env, IDU_HOME: box.iduHome, HOME: box.homeDir, USERPROFILE: box.homeDir }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	const exited = new Promise((done) => child.once("exit", done));
	try {
		const client = mcpClient(child);
		const init = await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
		assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, MEMORIA_SERVER);
		const listed = (await client.request("tools/list")).result as { tools: { name: string }[] };
		assert.deepEqual(listed.tools.map((tool) => tool.name), [...MEMORIA_TOOL_NAMES]);
		const found = (await client.request("tools/call", { name: "mem_search", arguments: { query: "armario" } })).result as { content: { text: string }[] };
		assert.match(found.content[0]!.text, /\[1\] \(decision\) Decisión del armario/);
		const refused = (await client.request("tools/call", { name: "mem_save", arguments: {} })).result as { isError?: boolean };
		assert.equal(refused.isError, true);
		assert.equal(((await client.request("nope/method")).error as { code: number }).code, -32601);
	} finally {
		child.stdin!.end();
		await exited;
		box.cleanup();
	}
});

test("the armario starts PODA's memoria itself, never from the user's configuration", async () => {
	const box = sandbox();
	fakeEngram(box.engram).close();
	const previous = process.env.IDU_HOME;
	process.env.IDU_HOME = box.iduHome;
	const broker = new ArmarioBroker({ harness: "codex", homeDir: box.homeDir, workingDir: box.project, logPath: "", servers: [MEMORIA_SERVER], suggested: [], readOnly: true });
	try {
		const tools = (await broker.call({ server: "memoria" })).content[0]!.text;
		assert.match(tools, /mem_search/);
		assert.doesNotMatch(tools, /not for this agent/, "every memoria tool only reads");
		const found = await broker.call({ server: "memoria", tool: "mem_get_observation", arguments: { id: 2 } });
		assert.equal(found.isError, undefined);
		assert.match(found.content[0]!.text, /Codex cancela herramientas/);
	} finally {
		await broker.close();
		if (previous === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous;
		box.cleanup();
	}
});

test("an orchestrator's memoria saves, revises by topic, and never touches what came from Engram", () => {
	const box = sandbox();
	const engram = fakeEngram(box.engram);
	const memoria = openMemoria(join(box.iduHome, "poda", "memoria.db"));
	try {
		const reader = new MemoriaTools(memoria, box.project, () => void importFromEngram(memoria, box.engram));
		assert.deepEqual(reader.list().map((tool) => tool.name), [...MEMORIA_TOOL_NAMES], "an agent's memoria has no tool that saves");
		assert.equal(reader.call("mem_save", { title: "x", content: "y" }).isError, true);

		const writer = new MemoriaTools(memoria, box.project, () => void importFromEngram(memoria, box.engram), true);
		assert.deepEqual(writer.list().map((tool) => tool.name), [...MEMORIA_TOOL_NAMES, ...MEMORIA_WRITE_TOOLS.map((tool) => tool.name)]);
		assert.match(writer.call("mem_save", { title: "Memoria propia", content: "PODA guarda sola.", type: "decision", topic_key: "poda/memoria" }).content[0]!.text, new RegExp(`Saved memory ${PODA_ID_BASE} in idu-pi`));
		assert.match(writer.call("mem_save", { title: "Memoria propia", content: "PODA guarda sola, revisado.", topic_key: "poda/memoria" }).content[0]!.text, new RegExp(`Revised memory ${PODA_ID_BASE}`), "the same topic is revised, not repeated");
		const saved = getObservation(memoria, PODA_ID_BASE, "idu-pi");
		assert.equal(saved?.content, "PODA guarda sola, revisado.");
		assert.equal(saved?.type, "decision", "a revision without a type keeps it");
		assert.match(writer.call("mem_save", { title: "Otra", content: "Sin tema." }).content[0]!.text, new RegExp(`Saved memory ${PODA_ID_BASE + 1}`));
		assert.equal(writer.call("mem_save", { title: "x" }).isError, true);
		assert.equal(writer.call("mem_save", { title: "x", content: "y".repeat(50_001) }).isError, true, "a log is not a memory");

		// Engram's memories are Engram's to change; another project's are not this one's.
		assert.match(writer.call("mem_update", { id: 1, content: "cambio" }).content[0]!.text, /copied from Engram/);
		assert.equal(writer.call("mem_delete", { id: 4 }).isError, true);
		assert.match(writer.call("mem_update", { id: PODA_ID_BASE + 1, title: "Otra, renombrada" }).content[0]!.text, /Updated/);
		assert.equal(getObservation(memoria, PODA_ID_BASE + 1)?.title, "Otra, renombrada");
		assert.match(writer.call("mem_update", { id: PODA_ID_BASE + 1, topic_key: "poda/memoria" }).content[0]!.text, /already has the topic/, "a topic names one memory");
		assert.match(writer.call("mem_delete", { id: PODA_ID_BASE + 1 }).content[0]!.text, /Deleted/);
		assert.equal(writer.call("mem_update", { id: PODA_ID_BASE + 1, title: "tarde" }).isError, true, "a deleted memory is not changed");
		assert.equal(getObservation(memoria, PODA_ID_BASE + 1), null);

		assert.match(writer.call("mem_session_summary", { content: "Cerramos el hito dos." }).content[0]!.text, /session summary/);
		assert.match(writer.call("mem_context", {}).content[0]!.text, /Session summary: idu-pi/);
		assert.match(writer.call("mem_save_prompt", { content: "guarda esto" }).content[0]!.text, new RegExp(`Kept prompt ${PODA_ID_BASE}`));
		assert.match(writer.call("mem_search_prompts", { query: "guarda esto" }).content[0]!.text, /guarda esto/);

		// An id in PODA's range found in Engram is not copied over PODA's memory.
		engram.prepare("insert into observations (id, sync_id, type, title, content, project, created_at, updated_at) values (?, 'obs-big', 'x', 'Intrusa', 'No debe pisar.', 'idu-pi', '2026-12-19 16:00:00', '2026-12-19 16:00:00')").run(PODA_ID_BASE);
		importFromEngram(memoria, box.engram);
		assert.equal(getObservation(memoria, PODA_ID_BASE)?.title, "Memoria propia");

		// A copy from Engram, even one that removes, leaves what PODA wrote as it was.
		engram.prepare("delete from observations where id = 2").run();
		assert.equal(importFromEngram(memoria, box.engram).removed, 1);
		assert.equal(getObservation(memoria, PODA_ID_BASE)?.content, "PODA guarda sola, revisado.");
		assert.equal(searchPrompts(memoria, "guarda esto", "idu-pi").length, 1);
	} finally {
		engram.close();
		memoria.close();
		box.cleanup();
	}
});

test("poda memoria reads its arguments strictly", () => {
	assert.deepEqual(parseMemoriaArgs(["--cwd", "--write"]), { command: "serve", workingDir: "--write", write: false }, "a folder named --write is a folder");
	assert.deepEqual(parseMemoriaArgs(["serve", "--write", "--cwd", "C:/p"]), { command: "serve", workingDir: "C:/p", write: true });
	assert.ok("error" in parseMemoriaArgs(["serve", "--writ"]));
	assert.ok("error" in parseMemoriaArgs(["--cwd"]));
	assert.ok("error" in parseMemoriaArgs(["--cwd", "a", "--cwd", "b"]));
	assert.ok("error" in parseMemoriaArgs(["serve", "extra"]));
	assert.ok("error" in parseMemoriaArgs(["serve", "--write", "--write"]));
	assert.equal((parseMemoriaArgs([]) as { command: string }).command, "status", "nothing at all asks what it holds");
});

test("poda memoria tells what it holds and refuses what it does not know", async () => {
	const box = sandbox();
	const previous = process.env.IDU_HOME;
	process.env.IDU_HOME = box.iduHome;
	try {
		const lines: string[] = [];
		assert.equal(await runMemoriaCli(["status"], (line) => lines.push(line)), 0);
		assert.equal(JSON.parse(lines[0]!).observations, 0);
		assert.equal(await runMemoriaCli(["nope"], (line) => lines.push(line)), 2);
		assert.match(lines[1]!, /Usage: poda memoria/);
	} finally {
		if (previous === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous;
		box.cleanup();
	}
});
