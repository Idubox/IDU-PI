/**
 * Counterexamples of the directed review (2026-12-18), with the real broker process and a fake provider:
 *   1. a request handed to the transport was released at no cost when the client left before the system confirmed the write;
 *   2. a complete usage report was dropped when the connection broke right after it;
 *   3. a settlement row with damaged amounts released a reservation whose send had started;
 *   4. of two settlement rows for one request, the first counted, even when it was the lower one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P07_5_BROKER_SCRIPT } from "../src/poda/p07-5-operational-broker.js";
import { podaRecoverReservations } from "../src/poda/p07-5-reservation-recovery.js";

const MODEL = "poda-model";
const TOKEN = "test-capability-token-0123456789";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ACTIVATION = JSON.stringify({
	schemaVersion: 1, authorizationSource: "approved_activation_artifact", runId: "r", operatorId: "o",
	missionContractSha256: "m", approvedRevisionSha: "a", verifierArtifactSha256: "v", budgetSha256: "b", policySha256: "p",
	provider: { provider: "commandcode", endpoint: "https://api.commandcode.ai/provider/v1" },
	egress: { allowedHost: "api.commandcode.ai", generalInternet: false },
	credential: { brokerOnly: true, workerAccess: false },
});
/** Sends the broker's egress to the fake provider. LATE_CONFIRM: the bytes leave at once and the write is confirmed 2 s later. */
const PRELOAD = `
const fs = require("fs"), net = require("net"), tls = require("tls");
const read = fs.readFileSync, connect = net.connect, write = net.Socket.prototype.write;
fs.readFileSync = (path, ...rest) => (path === "/broker/activation.json" ? Buffer.from(process.env.FAKE_ACTIVATION) : read(path, ...rest));
net.connect = () => {
  const socket = connect(Number(process.env.FAKE_PROVIDER_PORT), "127.0.0.1");
  socket.write = function (chunk, ...rest) {
    if (String(chunk).startsWith("CONNECT ")) { setImmediate(() => socket.emit("data", Buffer.from("HTTP/1.1 200 OK\\r\\n\\r\\n"))); return true; }
    const last = rest.length - 1;
    if (process.env.LATE_CONFIRM && typeof rest[last] === "function") { const done = rest[last]; rest[last] = (...args) => setTimeout(() => done(...args), 2000); }
    return write.call(this, chunk, ...rest);
  };
  return socket;
};
tls.connect = ({ socket }) => { socket.authorized = true; socket.getProtocol = () => "fake"; setImmediate(() => socket.emit("secureConnect")); return socket; };
`;

interface Row { requestId: string; status: string; settlement: string; requestSent: boolean | null; usage: { gross: number; newTokens: number } }

/** One request through the real broker. `provider` answers once the whole body has arrived. */
async function oneRequest(provider: (res: ServerResponse, leave: () => void) => void, env: Record<string, string> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "poda-review-a-"));
	const client = new AbortController();
	let received = 0;
	const server = createHttpServer((req, res) => {
		req.on("data", (chunk: Buffer) => { received += chunk.length; }).once("end", () => provider(res, () => client.abort()));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const free = createServer();
	await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
	const port = (free.address() as AddressInfo).port;
	await new Promise((resolve) => free.close(resolve));
	mkdirSync(join(dir, "control"));
	writeFileSync(join(dir, "control", "commands.jsonl"), "");
	writeFileSync(join(dir, "preload.cjs"), PRELOAD);
	writeFileSync(join(dir, "broker.cjs"), P07_5_BROKER_SCRIPT);
	writeFileSync(join(dir, "config.json"), JSON.stringify({
		missionId: "m", sessionId: "s", executionId: "e", expectedModel: MODEL, modelMaxTokens: 256, port, script: [], tokenSha256: sha(TOKEN),
		tokenExpiresAtEpochMs: Date.now() + 60_000, deadlineEpochMs: Date.now() + 60_000,
		requestLimits: { maxBytes: 262_144, maxConcurrent: 3, maxRequests: 64 }, budget: { maxGrossTokens: 60_000, maxNewTokens: 60_000 },
		upstream: { mode: "real_provider", allowedHost: "api.commandcode.ai", providerPath: "/provider/v1/chat/completions", proxy: { host: "egress-proxy", port: 8080 }, activationSha256: sha(ACTIVATION) },
	}));
	const state = join(dir, "state");
	const broker = spawn(process.execPath, ["--require", join(dir, "preload.cjs"), join(dir, "broker.cjs")], {
		env: { ...process.env, ...env, PODA_BROKER_CONFIG: join(dir, "config.json"), PODA_BROKER_STATE: state, PODA_BROKER_CONTROL: join(dir, "control"), FAKE_PROVIDER_PORT: String((server.address() as AddressInfo).port), FAKE_ACTIVATION: ACTIVATION },
		stdio: ["pipe", "pipe", "inherit"],
	});
	const read = (name: string) => { try { return readFileSync(join(state, name), "utf8"); } catch { return ""; } };
	const settled = () => read("accounting.jsonl").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row).filter((row) => typeof row.settlement === "string");
	try {
		broker.stdin!.write("fake-credential\n");
		await new Promise((resolve) => broker.stdout!.once("data", resolve));
		await fetch(`http://127.0.0.1:${port}/provider/v1/chat/completions`, {
			method: "POST", signal: client.signal, headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify({ model: MODEL, stream: true, max_tokens: 256, messages: [{ role: "user", content: "x".repeat(6_000) }] }),
		}).then((response) => response.text()).catch(() => "");
		for (const until = Date.now() + 10_000; settled().length === 0 && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 20));
		const rows = settled();
		assert.equal(rows.length, 1, "one settlement for one request");
		const reservation = JSON.parse(read("reservations.jsonl").split("\n")[0]) as { gross: number; newTokens: number };
		const recovery = podaRecoverReservations(read("reservations.jsonl"), read("accounting.jsonl"));
		return { received, reservation, row: rows[0], counted: [recovery.settledGross, recovery.settledNewTokens] };
	} finally {
		broker.kill("SIGKILL");
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
}

const report = (prompt: number) => `data: {"id":"x","model":"${MODEL}","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: {"id":"x","model":"${MODEL}","choices":[],"usage":{"prompt_tokens":${prompt},"completion_tokens":40,"total_tokens":${prompt + 40}}}\n\n`;
/** Sends the text and breaks the connection without ending the answer. */
const breakAfter = (text: string) => (res: ServerResponse) => {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.write(text, () => setTimeout(() => res.socket!.destroy(), 100));
};

test("1: a request that the provider received whole is never released, even when its write was not confirmed yet", async () => {
	const result = await oneRequest((_res, leave) => leave(), { LATE_CONFIRM: "1" });
	assert.ok(result.received > 6_000, "the provider received the whole body");
	assert.deepEqual(result.counted, [result.reservation.gross, result.reservation.newTokens]);
	assert.equal(result.row.settlement, "conservative_reservation_charge");
	assert.equal(result.row.requestSent, null, "nobody knows whether it was sent whole");
});

test("1b: the same when the connection fails instead of the client", async () => {
	const result = await oneRequest((res) => res.socket!.destroy(), { LATE_CONFIRM: "1" });
	assert.deepEqual(result.counted, [result.reservation.gross, result.reservation.newTokens]);
	assert.equal(result.row.status, "failed");
});

test("2: a complete report counts although the connection breaks right after it", async () => {
	const result = await oneRequest(breakAfter(`${report(9_000)}data: [DONE]\n\n`));
	assert.ok(result.reservation.gross < 9_040);
	assert.deepEqual(result.counted, [9_040, 9_040]);
	assert.equal(result.row.settlement, "observed_provider_usage");
	assert.equal(result.row.status, "failed", "the answer still counts as interrupted");
});

test("2b: without [DONE] nothing proves that the report was the last one, so the reservation is charged", async () => {
	const result = await oneRequest(breakAfter(report(1_500)));
	assert.deepEqual(result.counted, [result.reservation.gross, result.reservation.newTokens]);
	assert.equal(result.row.settlement, "conservative_reservation_charge");
});

const journal = `{"type":"reserved","id":"a","gross":6415,"newTokens":6415}\n{"type":"send_started","id":"a"}\n`;
const settlement = (gross: unknown, newTokens: unknown, id = "a") => `${JSON.stringify({ requestId: id, settlement: "observed_provider_usage", usage: { gross, newTokens } })}\n`;
/** The total, the rows added, and the same again once those rows are written. */
const recoverTwice = (accounting: string) => {
	const first = podaRecoverReservations(journal, accounting);
	const again = podaRecoverReservations(journal, accounting + first.rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
	assert.deepEqual([again.rows.length, again.settledGross, again.settledNewTokens], [0, first.settledGross, first.settledNewTokens], "recovering again changes nothing");
	return { counted: [first.settledGross, first.settledNewTokens], rows: first.rows.length, problems: first.problems.length };
};

test("3: a settlement with damaged amounts does not release a started reservation", () => {
	for (const bad of [null, undefined, -1, 1.5, "9040", {}]) assert.deepEqual(recoverTwice(settlement(bad, bad)), { counted: [6_415, 6_415], rows: 1, problems: 1 }, String(bad));
	assert.deepEqual(recoverTwice(settlement(9_040, null)), { counted: [9_040, 6_415], rows: 1, problems: 1 }, "the part that can be read still counts");
	assert.deepEqual(recoverTwice(settlement(0, 0)), { counted: [0, 0], rows: 0, problems: 0 }, "a valid zero stays a settlement");
});

test("4: two settlements of one request count once, with the higher figure, in any order", () => {
	for (const pair of [settlement(6_415, 6_415) + settlement(9_040, 9_040), settlement(9_040, 9_040) + settlement(6_415, 6_415)]) {
		assert.deepEqual(recoverTwice(pair), { counted: [9_040, 9_040], rows: 0, problems: 1 });
	}
});
