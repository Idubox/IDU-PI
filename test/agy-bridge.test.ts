import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
