import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/** An `agy acp` that asks for something in the middle of its turn and, as the real one, does not go on until it is answered. */
const FAKE = `
import { createInterface } from "node:readline";
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const asks = JSON.parse(process.env.FAKE_ASKS);
const heard = [];
let prompt = null;
const next = () => {
	const ask = asks[heard.length];
	if (ask) return say(ask);
	say({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: JSON.stringify(heard) } } } });
	say({ id: prompt, result: { stopReason: "end_turn" } });
};
createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (!message.method) {
		const answer = message.result?.outcome ?? { error: message.error?.code };
		// A turn that is told to be cancelled waits for a session/cancel that this client does not send.
		if (answer.outcome === "cancelled") return;
		heard.push(answer);
		return next();
	}
	if (message.method === "session/prompt") { prompt = message.id; return next(); }
	say({ id: message.id, result: { sessionId: "s" } });
});
`;

const OPTIONS = [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }];
const permission = (id: number | string, kind: string) => ({ id, method: "session/request_permission", params: { toolCall: { kind }, options: OPTIONS } });

function bridge(dir: string, mode: string, asks: readonly object[]): Promise<{ code: number | null; answers: unknown }> {
	const fake = join(dir, "fake-agy.mjs");
	writeFileSync(fake, FAKE);
	const child = spawn(process.execPath, [join(process.cwd(), "dist", "src", "poda", "terminal", "agy-acp-bridge.js"), "--worker", "--agy", fake, "--cwd", dir, "--mode", mode, "--prompt", "revisa"], {
		env: { ...process.env, FAKE_ASKS: JSON.stringify(asks) },
		stdio: ["ignore", "pipe", "ignore"],
		windowsHide: true,
	});
	let out = "";
	child.stdout.on("data", (chunk) => (out += String(chunk)));
	return new Promise((done) => {
		const hung = setTimeout(() => child.kill(), 15_000);
		child.once("close", (code) => {
			clearTimeout(hung);
			const result = out.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((record) => record.type === "result");
			done({ code, answers: result ? JSON.parse(result.result) : "hung" });
		});
	});
}

/** As the real agy 2026-12-24: a refusal ends the turn at once, without a word. It writes only when asked again, if `FAKE_SPEAKS_AT` says so. */
const FAKE_SILENT = `
import { createInterface } from "node:readline";
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let prompts = 0, prompt = null;
createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	const end = () => say({ id: prompt, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } } });
	if (!message.method) return end();
	if (message.method !== "session/prompt") return say({ id: message.id, result: { sessionId: "s" } });
	prompt = message.id;
	if (++prompts === Number(process.env.FAKE_SPEAKS_AT)) {
		say({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: message.params.prompt[0].text } } } });
		return end();
	}
	if (process.env.FAKE_PREAMBLE && prompts === 1) say({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "let me look" } } } });
	say({ id: "p" + prompts, method: "session/request_permission", params: { toolCall: { kind: "execute", title: "git status" }, options: [{ optionId: "no", kind: "reject_once" }] } });
});
`;

test("antigravity: a turn that ends at a refusal without a word is asked for its answer, twice at most, and its use is added up", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-agy-silent-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const fake = join(dir, "fake-agy.mjs");
	writeFileSync(fake, FAKE_SILENT);
	const run = (speaksAt: number) => {
		const done = spawnSync(process.execPath, [join(process.cwd(), "dist", "src", "poda", "terminal", "agy-acp-bridge.js"), "--worker", "--agy", fake, "--cwd", dir, "--mode", "plan", "--prompt", "revisa"], { env: { ...process.env, FAKE_SPEAKS_AT: String(speaksAt) }, encoding: "utf8", timeout: 15_000, windowsHide: true });
		return { code: done.status, ...done.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((record) => record.type === "result") };
	};
	const second = run(2);
	assert.equal(second.code, 0);
	assert.match(second.result, /only have permission to read: git status\. Do not try it again/);
	assert.deepEqual(second.usage, { inputTokens: 20, outputTokens: 2 });
	assert.match(run(3).result, /git status/);
	const never = run(9);
	assert.equal(never.is_error, true, "silence is told as an error, not as an empty answer");
	assert.match(never.result, /without an answer after being refused: git status$/);
	assert.deepEqual(never.usage, { inputTokens: 30, outputTokens: 3 }, "what it used is told also when it fails");
	process.env.FAKE_PREAMBLE = "1";
	t.after(() => delete process.env.FAKE_PREAMBLE);
	const onlyBefore = run(9);
	assert.equal(onlyBefore.is_error, true, "words from before the refusal are not the answer");
	assert.match(onlyBefore.result, /Before that it said: let me look/);
	delete process.env.FAKE_PREAMBLE;
	assert.deepEqual({ first: run(1).result }, { first: "revisa" }, "nothing refused: one prompt only");
});

/** As the real agy 2026-12-24: `session/load` tells the whole past again before it answers. */
const FAKE_RESUMED = `
import { createInterface } from "node:readline";
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (value) => say({ method: "session/update", params: { update: value } });
createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.method === "session/load") {
		update({ sessionUpdate: "tool_call", toolCallId: "old", title: "old tool", rawInput: {} });
		update({ sessionUpdate: "agent_message_chunk", content: { text: "OLD ANSWER" } });
	}
	if (message.method === "session/prompt") update({ sessionUpdate: "agent_message_chunk", content: { text: "new answer" } });
	say({ id: message.id, result: { sessionId: "s", stopReason: "end_turn" } });
});
`;

test("antigravity: a resumed session answers only with what this turn said", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-agy-resumed-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const fake = join(dir, "fake-agy.mjs");
	writeFileSync(fake, FAKE_RESUMED);
	const done = spawnSync(process.execPath, [join(process.cwd(), "dist", "src", "poda", "terminal", "agy-acp-bridge.js"), "--worker", "--agy", fake, "--cwd", dir, "--mode", "code", "--session", "s", "--prompt", "sigue"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
	const records = done.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
	assert.equal(records.find((record) => record.type === "result")?.result, "new answer");
	assert.doesNotMatch(done.stdout, /old tool|OLD ANSWER/);
});

/** As the real agy 1.6.4 with PODA's hook: a tool is announced, then refused before it runs, or it ends as any other. */
const FAKE_OWN_TOOLS = `
import { createInterface } from "node:readline";
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (value) => say({ method: "session/update", params: { update: value } });
createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.method === "session/prompt") {
		update({ sessionUpdate: "tool_call", toolCallId: "1", name: "invoke_subagent", status: "in_progress", rawInput: {} });
		update({ sessionUpdate: "tool_call_update", toolCallId: "1", name: "invoke_subagent", status: "failed", rawInput: {}, rawOutput: "tool call denied by pre-tool hook: use idu_do" });
		update({ sessionUpdate: "tool_call", toolCallId: "2", name: "run_command", status: "in_progress", rawInput: {} });
		update({ sessionUpdate: "tool_call_update", toolCallId: "2", name: "run_command", status: "failed", rawInput: {}, rawOutput: "exit status 1" });
		update({ sessionUpdate: "tool_call_update", toolCallId: "3", name: "write_file", status: "failed", rawInput: {}, rawOutput: "tool call denied by pre-tool hook: use idu_do" });
		update({ sessionUpdate: "tool_call", toolCallId: "4", name: "write_file", status: "completed", rawInput: {} });
		update({ sessionUpdate: "tool_call", toolCallId: "5", name: "edit_file", status: "in_progress", rawInput: {} });
		update({ sessionUpdate: "agent_message_chunk", content: { text: "done" } });
	}
	say({ id: message.id, result: { sessionId: "s", stopReason: "end_turn" } });
});
`;

test("antigravity: an orchestrator's own tool that PODA refused is not told as used; one that ran is", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-agy-own-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const fake = join(dir, "fake-agy.mjs");
	writeFileSync(fake, FAKE_OWN_TOOLS);
	const terminal = join(process.cwd(), "dist", "src", "poda", "terminal");
	const done = spawnSync(process.execPath, [join(terminal, "agy-acp-bridge.js"), "--agy", fake, "--cwd", dir, "--server", join(terminal, "delegate-server.js"), "--prompt", "cuenta"], { encoding: "utf8", timeout: 20_000, windowsHide: true, env: { ...process.env, PODA_AGY_POLICY: JSON.stringify({ PODA_DO_CWD: dir }) } });
	const used = done.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).flatMap((record) => record.message?.content ?? []).filter((block) => block.type === "tool_use").map((block) => block.name);
	// Announced only once it was refused: never told. Announced already ended, or still open when the turn ends: told.
	assert.deepEqual(used, ["run_command", "write_file", "edit_file"]);
	assert.ok(done.stdout.lastIndexOf('"tool_use"') < done.stdout.indexOf('"result":"done"'), "before the result");
	assert.match(done.stdout, /"result":"done"/);
});

test("antigravity: an agent that only reads is refused a command and goes on; it is never left waiting for an answer", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-agy-bridge-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const no = { outcome: "selected", optionId: "no" };
	const yes = { outcome: "selected", optionId: "yes" };
	const asks = [permission(7, "execute"), permission("a-text-id", "edit"), permission("b", "read"), { id: "c", method: "terminal/create", params: {} }];
	assert.deepEqual(await bridge(dir, "plan", asks), { code: 0, answers: [no, no, yes, { error: -32601 }] });
	// Without a kind, with one that nobody knows, or with no way to say no: still refused, and still answered.
	const onlyYes = { id: "f", method: "session/request_permission", params: { toolCall: { kind: "edit" }, options: [OPTIONS[0]] } };
	const noKind = { id: "e", method: "session/request_permission", params: { toolCall: { title: "WriteFile" }, options: OPTIONS } };
	assert.deepEqual(await bridge(dir, "plan", [noKind, permission("g", "other"), onlyYes]), { code: 0, answers: [no, no, { error: -32000 }] });
	assert.deepEqual(await bridge(dir, "code", [permission("d", "execute")]), { code: 0, answers: [yes] }, "one that writes keeps its permission");
});
