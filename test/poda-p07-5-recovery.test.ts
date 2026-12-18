/**
 * R-1: a broker that stops with requests in flight. Faults are injected at every step of a request, the broker dies,
 * recovery runs (the restarted broker and the controller's function, several times), and an independent model checks
 * the result.
 *
 * The model reads only what the provider side observed (bytes of each request that reached it, counted by the fake
 * proxy) and what the provider answered. Per durable reservation it requires:
 *   - bytes reached the provider: imputed in full (gross and new tokens), or confirmed when a valid report was settled
 *     live; never released;
 *   - nothing reached the provider: released or imputed (both safe);
 *   - exactly one settlement row per reservation id, after any number of recoveries;
 *   - a restarted broker starts from the sum of the settlements, and its remaining budget is max minus that sum.
 * A request whose reservation never became durable must cost nothing and must never reach the provider.
 *
 * PODA_RECOVERY_MUTANT breaks the implementation on purpose (negative controls); the model must then fail.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { P07_5_BROKER_SCRIPT, recoverPodaBrokerState } from "../src/poda/p07-5-operational-broker.js";

const BROKER_MODULE = fileURLToPath(new URL("../src/poda/p07-5-operational-broker.js", import.meta.url));
const MODEL = "poda-model";
const TOKEN = "test-capability-token-0123456789";
const ACTIVATION = JSON.stringify({
	schemaVersion: 1, authorizationSource: "approved_activation_artifact", runId: "r", operatorId: "o",
	missionContractSha256: "m", approvedRevisionSha: "a", verifierArtifactSha256: "v", budgetSha256: "b", policySha256: "p",
	provider: { provider: "commandcode", endpoint: "https://api.commandcode.ai/provider/v1" },
	egress: { allowedHost: "api.commandcode.ai", generalInternet: false },
	credential: { brokerOnly: true, workerAccess: false },
});
const MAX = 60_000;
const PROMPT = 1_500;
const COMPLETION = 40;

/** Redirects the broker's egress to the fake proxy, and injects the fault named by FAULT. */
const PRELOAD = `
const fs = require("fs"), net = require("net"), tls = require("tls");
const read = fs.readFileSync, connect = net.connect;
fs.readFileSync = (path, ...rest) => (path === "/broker/activation.json" ? Buffer.from(process.env.FAKE_ACTIVATION) : read(path, ...rest));
net.connect = (port, host) => {
  if (host !== "egress-proxy") throw new Error("unexpected destination");
  return connect(Number(process.env.FAKE_PROVIDER_PORT), "127.0.0.1");
};
tls.connect = ({ socket }) => {
  socket.authorized = true;
  socket.getProtocol = () => "fake";
  setImmediate(() => socket.emit("secureConnect"));
  return socket;
};
const fault = process.env.FAULT || "";
const die = () => process.kill(process.pid, "SIGKILL");
const ioError = () => Object.assign(new Error("EIO: i/o error (injected)"), { code: "EIO" });
const files = new Map();
const open0 = fs.openSync, write0 = fs.writeSync, fsync0 = fs.fsyncSync, append0 = fs.appendFileSync;
let lastType = null;
fs.openSync = (p, ...rest) => { const fd = open0(p, ...rest); files.set(fd, String(p)); return fd; };
let shorted = false;
fs.writeSync = (fd, data, ...rest) => {
  const file = files.get(fd) || "";
  let text = typeof data === "string" ? data : "";
  if (typeof data !== "string") {
    const off = typeof rest[0] === "number" ? rest[0] : 0;
    const len = typeof rest[1] === "number" ? rest[1] : data.length - off;
    text = Buffer.from(data.buffer, data.byteOffset + off, len).toString("utf8");
  }
  const type = file.endsWith("reservations.jsonl") ? (/"type":"(\\w+)"/.exec(text) || [])[1] : null;
  if (type) {
    lastType = type;
    if (fault === "before_reserve" && type === "reserved") die();
    if (fault === "torn_reserve" && type === "reserved") { write0(fd, text.slice(0, Math.floor(text.length / 2))); die(); }
    if (fault === "eio_reserve" && type === "reserved") throw ioError();
    if (fault === "eio_send" && type === "send_started") throw ioError();
    // The kernel accepts only part of the line and says so in the return value; nothing fails.
    if (fault === "short_send" && type === "send_started" && !shorted) {
      shorted = true;
      const half = Buffer.from(text).subarray(0, Math.floor(Buffer.byteLength(text) / 2));
      return write0(fd, half, 0, half.length);
    }
  }
  return write0(fd, data, ...rest);
};
fs.fsyncSync = (fd) => {
  const result = fsync0(fd);
  const file = files.get(fd) || "";
  if (file.endsWith("reservations.jsonl") && fault === "after_reserve" && lastType === "reserved") die();
  if (file.endsWith("reservations.jsonl") && fault === "after_send_started" && lastType === "send_started") die();
  if (file.endsWith("accounting.jsonl") && fault === "recovery_after_first_row") die();
  return result;
};
fs.appendFileSync = (p, data, ...rest) => {
  if (String(p).endsWith("accounting.jsonl") && String(data).includes("observed_provider_usage")) {
    if (fault === "before_settle") die();
    if (fault === "after_settle") { append0(p, data, ...rest); die(); }
  }
  return append0(p, data, ...rest);
};
if (fault === "during_send") {
  const write = net.Socket.prototype.write;
  net.Socket.prototype.write = function (chunk, ...rest) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("latin1") : String(chunk);
    if (text.includes("POST /provider")) { write.call(this, text.slice(0, Math.floor(text.length / 2)), "latin1", die); return true; }
    return write.call(this, chunk, ...rest);
  };
}
`;

/** Breaks the implementation on purpose. Each must make the model fail. */
const MUTANTS: Record<string, [string, string][]> = {
	// The restarted broker writes no settlement for what it recovered.
	missing_settlement: [["for (const row of recovery.rows) durableAppend(ACCOUNTING_FILE,", "for (const row of []) durableAppend(ACCOUNTING_FILE,"]],
	// Recovery ignores settlements already written, so every recovery settles again.
	duplicate_settlement: [["if (settledIds.has(requestId))\n            continue;", "if (false)\n            continue;"]],
	// Recovery releases a reservation whose send had started.
	undue_release: [["const sendStarted = started.has(requestId);", "const sendStarted = false;"]],
	// The reservation is never journaled, so nothing can recover it.
	reserved_without_recovery: [["journal({ type: 'reserved',", "void ({ type: 'reserved',"]],
	// The restarted broker starts from zero instead of the settled total.
	wrong_budget_after_restart: [["settled.gross = recovery.settledGross;", "settled.gross = 0;"]],
	// A short write is taken as complete.
	short_write_accepted: [["while (written < bytes.length) {", "if (written < bytes.length) {"]],
	// A last row without its newline is ignored again.
	unterminated_row_ignored: [['for (const part of text.split("\\n")) {', 'for (const part of text.split("\\n").slice(0, -1)) {']],
};
function brokerScript(): string {
	const mutant = process.env.PODA_RECOVERY_MUTANT;
	if (!mutant) return P07_5_BROKER_SCRIPT;
	let script = P07_5_BROKER_SCRIPT;
	for (const [from, to] of MUTANTS[mutant] ?? [["(unknown mutant)", ""]]) {
		assert.ok(script.includes(from), `mutant ${mutant} does not apply: ${from}`);
		script = script.replace(from, to);
	}
	return script;
}

type ProviderMode = "hold" | "first_chunk" | "valid" | "reset";
type Rec = { requestId?: string; settlement?: string; reason?: string; usage?: { gross?: number; newTokens?: number } };
interface Lab {
	readonly dir: string;
	readonly state: string;
	/** Bytes of request that reached the provider, per proxied connection, in connection order. */
	readonly providerBytes: number[];
	readonly providerBodies: { complete: number };
	start(fault?: string): Promise<{ child: ChildProcess; port: number; closed: Promise<unknown> }>;
	close(): Promise<void>;
}

async function makeLab(mode: ProviderMode, onBody?: () => void): Promise<Lab> {
	const dir = mkdtempSync(join(tmpdir(), "poda-recovery-"));
	const state = join(dir, "state");
	const providerBytes: number[] = [];
	const providerBodies = { complete: 0 };
	const event = (fields: string) => `data: {"id":"x","model":"${MODEL}","choices":[]${fields}}\n\n`;
	const provider = createHttpServer((req, res) => {
		req.resume().once("end", () => {
			providerBodies.complete += 1;
			onBody?.();
			if (mode === "hold") return;
			if (mode === "reset") return void req.socket.destroy();
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = event(`,"choices":[{"index":0,"delta":{"content":"hello"}}]`);
			if (mode === "first_chunk") return void res.write(chunk);
			res.end(chunk + event(`,"usage":{"prompt_tokens":${PROMPT},"completion_tokens":${COMPLETION},"total_tokens":${PROMPT + COMPLETION}}`) + "data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
	// The proxy relays the tunnel to the provider and counts what the broker sent through it.
	const sockets = new Set<Socket>();
	const proxy = createServer((socket: Socket) => {
		sockets.add(socket);
		socket.once("data", () => {
			const index = providerBytes.push(0) - 1;
			const upstream = connect((provider.address() as AddressInfo).port, "127.0.0.1", () => socket.write("HTTP/1.1 200 OK\r\n\r\n"));
			sockets.add(upstream);
			socket.on("data", (chunk: Buffer) => {
				providerBytes[index] += chunk.length;
				upstream.write(chunk);
			});
			upstream.on("data", (chunk: Buffer) => socket.write(chunk));
			socket.on("close", () => upstream.destroy());
			upstream.on("close", () => socket.destroy());
			socket.on("error", () => upstream.destroy());
			upstream.on("error", () => socket.destroy());
		});
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	writeFileSync(join(dir, "preload.cjs"), PRELOAD);
	writeFileSync(join(dir, "broker.cjs"), brokerScript());
	mkdirSync(join(dir, "control"));
	writeFileSync(join(dir, "control", "commands.jsonl"), "");
	const start = async (fault = "") => {
		const free = createServer();
		await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
		const port = (free.address() as AddressInfo).port;
		await new Promise((resolve) => free.close(resolve));
		writeFileSync(join(dir, "config.json"), JSON.stringify({
			missionId: "m", sessionId: "s", executionId: "e", expectedModel: MODEL, modelMaxTokens: 256, port, script: [],
			tokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
			tokenExpiresAtEpochMs: Date.now() + 120_000, deadlineEpochMs: Date.now() + 120_000,
			requestLimits: { maxBytes: 262_144, maxConcurrent: 3, maxRequests: 64 },
			budget: { maxGrossTokens: MAX, maxNewTokens: MAX },
			upstream: {
				mode: "real_provider", allowedHost: "api.commandcode.ai", providerPath: "/provider/v1/chat/completions",
				proxy: { host: "egress-proxy", port: 8080 }, activationSha256: createHash("sha256").update(ACTIVATION).digest("hex"),
			},
		}));
		const child = spawn(process.execPath, ["--require", join(dir, "preload.cjs"), join(dir, "broker.cjs")], {
			env: {
				...process.env, PODA_BROKER_CONFIG: join(dir, "config.json"), PODA_BROKER_STATE: state, PODA_BROKER_CONTROL: join(dir, "control"),
				FAKE_PROVIDER_PORT: String((proxy.address() as AddressInfo).port), FAKE_ACTIVATION: ACTIVATION, FAULT: fault,
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		const closed = new Promise((resolve) => child.once("close", resolve));
		child.stdin!.write("fake-credential\n");
		await Promise.race([new Promise((resolve) => child.stdout!.once("data", resolve)), closed.then(() => Promise.reject(new Error("the broker did not start")))]);
		return { child, port, closed };
	};
	const close = async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise((resolve) => proxy.close(resolve));
		provider.closeAllConnections();
		await new Promise((resolve) => provider.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	};
	return { dir, state, providerBytes, providerBodies, start, close };
}

const body = JSON.stringify({ model: MODEL, stream: true, max_tokens: 256, messages: [{ role: "user", content: "x".repeat(6_000) }] });
async function send(port: number, onFirstChunk?: () => void): Promise<void> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/provider/v1/chat/completions`, {
			method: "POST", body, headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
		});
		if (onFirstChunk && response.status === 200) {
			await response.body!.getReader().read();
			onFirstChunk();
		}
		await response.text().catch(() => "");
	} catch {
		// The broker died under the request.
	}
}

const lines = <T>(file: string): T[] =>
	existsSync(file) ? readFileSync(file, "utf8").split("\n").flatMap((line) => { try { return [JSON.parse(line) as T]; } catch { return []; } }) : [];

interface Outcome {
	readonly reservations: Map<string, { gross: number; newTokens: number; started: boolean }>;
	readonly rows: Rec[];
	readonly status: { settledGross: number; settledNewTokens: number; remainingGross: number; remainingNewTokens: number } | null;
	readonly rowsAfterFirstRecovery: number;
}

/** Restarts the broker on the same state `times` times, and runs the controller's recovery `times` times. */
async function recover(lab: Lab, times: number, options: { killFirstRecovery?: boolean } = {}): Promise<Outcome> {
	const accounting = join(lab.state, "accounting.jsonl");
	if (options.killFirstRecovery) {
		// The controller's recovery dies after writing its first row.
		spawnSync(process.execPath, ["--require", join(lab.dir, "preload.cjs"), "--input-type=module", "-e",
			`const m = await import(${JSON.stringify("file://" + BROKER_MODULE)}); m.recoverPodaBrokerState(${JSON.stringify(lab.state)});`],
		{ env: { ...process.env, FAULT: "recovery_after_first_row", FAKE_ACTIVATION: ACTIVATION, FAKE_PROVIDER_PORT: "1" } });
	}
	// The restarted broker recovers on its own; repeated restarts and then the controller's recovery must add nothing.
	let rowsAfterFirstRecovery = -1;
	let status: Outcome["status"] = null;
	const restart = async () => {
		const broker = await lab.start();
		status = (JSON.parse(readFileSync(join(lab.state, "status.json"), "utf8")) as { budget: NonNullable<Outcome["status"]> }).budget;
		broker.child.kill();
		await broker.closed;
	};
	for (let i = 0; i < times; i += 1) {
		await restart();
		if (i === 0) rowsAfterFirstRecovery = lines<Rec>(accounting).length;
	}
	for (let i = 0; i < times; i += 1) recoverPodaBrokerState(lab.state);
	await restart();
	const reservations = new Map<string, { gross: number; newTokens: number; started: boolean }>();
	for (const e of lines<{ type: string; id: string; gross: number; newTokens: number }>(join(lab.state, "reservations.jsonl"))) {
		if (e.type === "reserved") reservations.set(e.id, { gross: e.gross, newTokens: e.newTokens, started: false });
		if (e.type === "send_started" && reservations.has(e.id)) reservations.get(e.id)!.started = true;
	}
	return { reservations, rows: lines<Rec>(accounting), status, rowsAfterFirstRecovery };
}

/** The independent model. Returns every disagreement. */
function judge(lab: Lab, outcome: Outcome, options: { validReportSettled?: boolean; concurrent?: number }): string[] {
	const problems: string[] = [];
	const reached = lab.providerBytes.filter((bytes) => bytes > 0).length;
	const settlements = outcome.rows.filter((row) => typeof row.settlement === "string" && typeof row.requestId === "string");
	let gross = 0;
	let fresh = 0;
	for (const [id, reservation] of outcome.reservations) {
		const mine = settlements.filter((row) => row.requestId === id);
		if (mine.length !== 1) {
			problems.push(`${id}: ${mine.length} settlement rows`);
			continue;
		}
		const row = mine[0];
		const charged = { gross: row.usage?.gross ?? NaN, newTokens: row.usage?.newTokens ?? NaN };
		const isImputed = charged.gross === reservation.gross && charged.newTokens === reservation.newTokens;
		const isConfirmed = options.validReportSettled === true && row.settlement === "observed_provider_usage" && charged.gross === PROMPT + COMPLETION && charged.newTokens === PROMPT + COMPLETION;
		const isReleased = charged.gross === 0 && charged.newTokens === 0;
		// One request per lab unless concurrent: then every reservation shares the same fate.
		if (reached > 0 && !(isImputed || isConfirmed)) problems.push(`${id}: bytes reached the provider, settled ${row.settlement} ${charged.gross}/${charged.newTokens} of ${reservation.gross}/${reservation.newTokens}`);
		if (reached === 0 && !(isImputed || isReleased)) problems.push(`${id}: never reached the provider, settled ${row.settlement} ${charged.gross}/${charged.newTokens}`);
		gross += charged.gross;
		fresh += charged.newTokens;
	}
	// A settlement for an id with no durable reservation is only valid with no cost.
	for (const row of settlements) {
		if (!outcome.reservations.has(row.requestId!) && ((row.usage?.gross ?? 0) !== 0 || (row.usage?.newTokens ?? 0) !== 0)) problems.push(`${row.requestId}: charged without a durable reservation`);
	}
	if (outcome.reservations.size === 0 && reached > 0) problems.push(`${reached} request(s) reached the provider with no durable reservation`);
	if (options.concurrent && outcome.reservations.size !== options.concurrent) problems.push(`${outcome.reservations.size} reservations for ${options.concurrent} concurrent requests`);
	if (outcome.rows.length !== outcome.rowsAfterFirstRecovery) problems.push(`recovery repeated added rows: ${outcome.rowsAfterFirstRecovery} -> ${outcome.rows.length}`);
	const s = outcome.status;
	if (!s) problems.push("no status after restart");
	else {
		if (s.settledGross !== gross || s.settledNewTokens !== fresh) problems.push(`restarted broker settled ${s.settledGross}/${s.settledNewTokens}, settlements sum ${gross}/${fresh}`);
		if (s.remainingGross !== MAX - gross || s.remainingNewTokens !== MAX - fresh) problems.push(`remaining ${s.remainingGross}/${s.remainingNewTokens}, expected ${MAX - gross}/${MAX - fresh}`);
	}
	return problems;
}

interface Scenario {
	readonly name: string;
	readonly mode: ProviderMode;
	readonly fault?: string;
	/** The test kills the broker: when the provider has the whole body, or when the client has the first chunk. */
	readonly killOn?: "body" | "first_chunk";
	readonly concurrent?: number;
	readonly validReportSettled?: boolean;
	readonly killFirstRecovery?: boolean;
}

const SCENARIOS: Scenario[] = [
	{ name: "before the reservation is written", mode: "valid", fault: "before_reserve" },
	{ name: "after the reservation, before the send", mode: "valid", fault: "after_reserve" },
	{ name: "after send_started is durable, before any byte leaves", mode: "valid", fault: "after_send_started" },
	{ name: "during the send (half the request written)", mode: "valid", fault: "during_send" },
	{ name: "after the send, no answer", mode: "hold", killOn: "body" },
	{ name: "during the stream", mode: "first_chunk", killOn: "first_chunk" },
	{ name: "after a valid report, before settling", mode: "valid", fault: "before_settle" },
	{ name: "after settling", mode: "valid", fault: "after_settle", validReportSettled: true },
	{ name: "three concurrent requests during the stream, recovery killed after its first row", mode: "first_chunk", killOn: "first_chunk", concurrent: 3, killFirstRecovery: true },
	{ name: "torn reservation line", mode: "valid", fault: "torn_reserve" },
	{ name: "the reservation cannot be persisted", mode: "valid", fault: "eio_reserve" },
	{ name: "send_started cannot be persisted", mode: "valid", fault: "eio_send" },
	{ name: "short write of send_started (fewer bytes written, no error)", mode: "hold", fault: "short_send", killOn: "body" },
];

async function runScenario(scenario: Scenario): Promise<string[]> {
	let killer: (() => void) | null = null;
	const lab = await makeLab(scenario.mode, () => scenario.killOn === "body" && killer?.());
	try {
		const broker = await lab.start(scenario.fault);
		killer = () => broker.child.kill("SIGKILL");
		const n = scenario.concurrent ?? 1;
		let firstChunks = 0;
		await Promise.race([
			Promise.all(Array.from({ length: n }, () => send(broker.port, scenario.killOn === "first_chunk" ? () => { if ((firstChunks += 1) === n) killer!(); } : undefined))),
			broker.closed,
		]);
		// Faults that do not kill (persistence errors) leave the broker running: stop it.
		await new Promise((resolve) => setTimeout(resolve, 150));
		if (broker.child.exitCode === null && broker.child.signalCode === null) broker.child.kill("SIGKILL");
		await broker.closed;
		const outcome = await recover(lab, 3, { killFirstRecovery: scenario.killFirstRecovery });
		const tally: Record<string, number> = {};
		for (const row of outcome.rows) if (typeof row.settlement === "string") tally[row.settlement] = (tally[row.settlement] ?? 0) + 1;
		console.log(`scenario: ${scenario.name} | reservations ${outcome.reservations.size} (started ${[...outcome.reservations.values()].filter((r) => r.started).length}) | reached provider ${lab.providerBytes.filter((b) => b > 0).length} (complete bodies ${lab.providerBodies.complete}) | settlements ${JSON.stringify(tally)} | remaining ${outcome.status?.remainingGross}/${outcome.status?.remainingNewTokens}`);
		return judge(lab, outcome, scenario);
	} finally {
		await lab.close();
	}
}

test("recovery after a broker dies at any step settles every reservation once, conservatively (R-1)", { timeout: 600_000 }, async () => {
	const failures: string[] = [];
	for (const scenario of SCENARIOS) {
		const problems = await runScenario(scenario);
		if (problems.length > 0) failures.push(`${scenario.name}: ${problems.join("; ")}`);
	}
	assert.deepEqual(failures, []);
});

test("when does the request leave: a request the provider received in full is never released", { timeout: 300_000 }, async () => {
	// The provider drops the connection the moment it holds the whole body. A release would mean the broker decided
	// "never sent" for a request the provider had: 'finish' had not fired yet.
	const rounds = Number(process.env.PODA_FINISH_ROUNDS ?? 30);
	const tally = { fullBody: 0, released: 0, imputed: 0 };
	for (let i = 0; i < rounds; i += 1) {
		const lab = await makeLab("reset");
		try {
			const broker = await lab.start();
			await send(broker.port);
			await new Promise((resolve) => setTimeout(resolve, 50));
			broker.child.kill();
			await broker.closed;
			const rows = lines<Rec>(join(lab.state, "accounting.jsonl")).filter((row) => typeof row.settlement === "string");
			if (lab.providerBodies.complete > 0) tally.fullBody += 1;
			tally.released += rows.filter((row) => row.settlement === "reservation_released_before_send").length;
			tally.imputed += rows.filter((row) => (row.usage?.gross ?? 0) > 0).length;
		} finally {
			await lab.close();
		}
	}
	console.log(`finish timing: ${JSON.stringify(tally)} over ${rounds} rounds`);
	assert.equal(tally.fullBody, rounds);
	assert.equal(tally.released, 0, "a request the provider held in full was released");
});

test("a last settlement row without its newline is counted once, never settled again (R3)", { timeout: 120_000 }, async () => {
	const lab = await makeLab("valid");
	try {
		mkdirSync(lab.state, { recursive: true });
		writeFileSync(join(lab.state, "reservations.jsonl"), [
			{ type: "reserved", id: "brk-x-1", gross: 8415, newTokens: 8415 },
			{ type: "send_started", id: "brk-x-1" },
		].map((e) => JSON.stringify(e) + "\n").join(""));
		// A complete, valid row whose newline was never written.
		writeFileSync(join(lab.state, "accounting.jsonl"), JSON.stringify({ requestId: "brk-x-1", settlement: "observed_provider_usage", usage: { gross: 1540, newTokens: 1540 } }));
		const outcome = await recover(lab, 3);
		const mine = outcome.rows.filter((row) => row.requestId === "brk-x-1" && typeof row.settlement === "string");
		assert.equal(mine.length, 1, `settlement rows for the reservation: ${mine.map((row) => row.settlement).join(", ")}`);
		assert.equal(mine[0].settlement, "observed_provider_usage");
		assert.deepEqual({ gross: outcome.status?.settledGross, newTokens: outcome.status?.settledNewTokens }, { gross: 1540, newTokens: 1540 });
	} finally {
		await lab.close();
	}
});
