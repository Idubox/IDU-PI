import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { podaAnchorTokens } from "../src/poda/p07-5-input-estimate.js";
import { P07_5_BROKER_SCRIPT } from "../src/poda/p07-5-operational-broker.js";

// The unmodified broker runs in real_provider mode. Only its way out is replaced:
// no name is resolved, nothing leaves this machine and the credential is fake.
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
`;
const MODEL = "poda-model";
const TOKEN = "test-capability-token-0123456789";
const ACTIVATION = JSON.stringify({
	schemaVersion: 1, authorizationSource: "approved_activation_artifact", runId: "r", operatorId: "o",
	missionContractSha256: "m", approvedRevisionSha: "a", verifierArtifactSha256: "v", budgetSha256: "b", policySha256: "p",
	provider: { provider: "commandcode", endpoint: "https://api.commandcode.ai/provider/v1" },
	egress: { allowedHost: "api.commandcode.ai", generalInternet: false },
	credential: { brokerOnly: true, workerAccess: false },
});
const BODY = JSON.stringify({ model: MODEL, stream: true, max_tokens: 256, messages: [{ role: "user", content: "x".repeat(8_000) }] });

type Settled = {
	status: string;
	reason?: string;
	settlement: string;
	reservation: { gross: number };
	budgetAfter: { settledGross: number; settledNewTokens: number };
	usageReport?: { usable: boolean; reason: string | null; cacheMeaning: string | null; profileEnded: unknown };
};
/** One provider answer: its SSE data lines, sent in one write. A cancelled answer is cut by the client after that write. */
type Answer = { lines: readonly string[]; cancel?: boolean };
type RunOptions = { usageReading?: unknown; maxGrossTokens?: number };
const event = (fields: string) => `{"id":"x","model":"${MODEL}","choices":[]${fields}}`;
const usageLines = (usage: string | null, done: boolean) => [event(usage === null ? "" : `,"usage":${usage}`), ...(done ? ["[DONE]"] : [])];

/** Sends one request whose answer carries `usage`, as JSON text so that 1e999 can be sent, and returns how it was settled. */
async function settle(usage: string | null, cancel = false): Promise<Settled> {
	return (await run([{ lines: usageLines(usage, !cancel), cancel }])).at(-1)!;
}

/** The broker could not take its port and ended before it was ready: nothing was sent to it yet. */
class BrokerDidNotStart extends Error {}

/**
 * Sends one request per answer to one broker, in order, and returns every accounting record.
 * The broker's port is found free and then released, so another process may take it first: only a broker that ended
 * with EADDRINUSE before it was ready is tried again, on a new port. Any other failure to start fails the test.
 */
async function run(answers: readonly Answer[], options: RunOptions = {}): Promise<Settled[]> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await runOnce(answers, options);
		} catch (err) {
			if (!(err instanceof BrokerDidNotStart) || attempt >= 3) throw err;
		}
	}
}

async function runOnce(answers: readonly Answer[], options: RunOptions = {}): Promise<Settled[]> {
	const dir = mkdtempSync(join(tmpdir(), "poda-telemetry-"));
	let served = 0;
	const provider = createHttpServer((req, res) => {
		const answer = answers[served++];
		req.resume().once("end", () => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			const text = answer.lines.map((line) => `data: ${line}\n\n`).join("");
			if (answer.cancel) res.write(text);
			else res.end(text);
		});
	});
	const proxy = createServer((socket) => socket.once("data", () => {
		socket.write("HTTP/1.1 200 OK\r\n\r\n");
		provider.emit("connection", socket);
	}));
	const free = createServer();
	await Promise.all([proxy, free].map((server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))));
	const port = (free.address() as AddressInfo).port;
	await new Promise((resolve) => free.close(resolve));
	const paths = { config: join(dir, "config.json"), state: join(dir, "state"), control: join(dir, "control") };
	mkdirSync(paths.control);
	writeFileSync(join(paths.control, "commands.jsonl"), "");
	writeFileSync(join(dir, "preload.cjs"), PRELOAD);
	writeFileSync(join(dir, "broker.cjs"), P07_5_BROKER_SCRIPT);
	writeFileSync(paths.config, JSON.stringify({
		missionId: "m", sessionId: "s", executionId: "e", expectedModel: MODEL, modelMaxTokens: 256, port, script: [],
		tokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
		tokenExpiresAtEpochMs: Date.now() + 60_000, deadlineEpochMs: Date.now() + 60_000,
		requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 5 },
		budget: { maxGrossTokens: options.maxGrossTokens ?? 100_000, maxNewTokens: options.maxGrossTokens ?? 100_000 },
		...(options.usageReading ? { usageReading: options.usageReading } : {}),
		upstream: {
			mode: "real_provider", allowedHost: "api.commandcode.ai", providerPath: "/provider/v1/chat/completions",
			proxy: { host: "egress-proxy", port: 8080 }, activationSha256: createHash("sha256").update(ACTIVATION).digest("hex"),
		},
	}));
	const child = spawn(process.execPath, ["--require", join(dir, "preload.cjs"), join(dir, "broker.cjs")], {
		env: {
			...process.env, PODA_BROKER_CONFIG: paths.config, PODA_BROKER_STATE: paths.state, PODA_BROKER_CONTROL: paths.control,
			FAKE_PROVIDER_PORT: String((proxy.address() as AddressInfo).port), FAKE_ACTIVATION: ACTIVATION,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
		process.stderr.write(chunk);
	});
	const closed = new Promise((resolve) => child.once("close", resolve));
	try {
		child.stdin.write("fake-credential\n");
		await Promise.race([new Promise((resolve) => child.stdout.once("data", resolve)), closed.then(() => Promise.reject(/\bEADDRINUSE\b/.test(stderr) ? new BrokerDidNotStart("the broker's port was taken") : new Error("the broker did not start")))]);
		const accounting = join(paths.state, "accounting.jsonl");
		const records = () => (existsSync(accounting) ? readFileSync(accounting, "utf8").split("\n").slice(0, -1) : []);
		for (const answer of answers) {
			const before = records().length;
			const abort = new AbortController();
			const response = await fetch(`http://127.0.0.1:${port}/provider/v1/chat/completions`, {
				method: "POST", body: BODY, signal: abort.signal, headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
			});
			if (answer.cancel && response.status === 200) {
				await response.body!.getReader().read();
				abort.abort();
			} else await response.text();
			let attempt = 0;
			while (records().length === before) {
				if ((attempt += 1) > 400) throw new Error("nothing was settled");
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		}
		return records().map((line) => JSON.parse(line) as Settled);
	} finally {
		child.kill();
		await closed;
		proxy.close();
		provider.closeAllConnections();
		rmSync(dir, { recursive: true, force: true });
	}
}

const UNUSABLE: Record<string, string | null> = {
	"no report": null,
	"no input": '{"completion_tokens":10,"total_tokens":2010}',
	"no output": '{"prompt_tokens":2000}',
	"only a total": '{"total_tokens":2010}',
	"input of zero": '{"prompt_tokens":0,"completion_tokens":10,"total_tokens":10}',
	"negative input": '{"prompt_tokens":-5000,"completion_tokens":10,"total_tokens":-4990}',
	"negative output": '{"prompt_tokens":2000,"completion_tokens":-1500,"total_tokens":500}',
	"negative cached part": '{"prompt_tokens":2000,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":-500}}',
	"fraction": '{"prompt_tokens":2000.5,"completion_tokens":10,"total_tokens":2010.5}',
	"not finite": '{"prompt_tokens":1e999,"completion_tokens":10}',
	"cached part not finite": '{"prompt_tokens":2000,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":1e999}}',
	"text": '{"prompt_tokens":"2000","completion_tokens":10}',
	"two different cached values": '{"prompt_tokens":2000,"completion_tokens":10,"cache_read_input_tokens":1500,"prompt_tokens_details":{"cached_tokens":500}}',
	"a total that matches none of its parts": '{"prompt_tokens":2000,"completion_tokens":10,"total_tokens":2500}',
	"total below its parts": '{"prompt_tokens":2000,"completion_tokens":10,"total_tokens":1000}',
};

for (const cancel of [false, true]) {
	test(`the whole reservation is charged when the telemetry cannot be used, ${cancel ? "cancelled" : "completed"}`, async (t) => {
		for (const [name, usage] of Object.entries(UNUSABLE)) {
			await t.test(name, async () => {
				const { settlement, reservation, budgetAfter } = await settle(usage, cancel);
				assert.equal(settlement, cancel ? "conservative_reservation_charge" : "conservative_usage_unobserved");
				assert.deepEqual(budgetAfter, { settledGross: reservation.gross, settledNewTokens: reservation.gross });
			});
		}
	});
}

test("a usable report is charged by its figures, and by its total when a part is outside the input", async () => {
	const charge = async (usage: object) => {
		const { settlement, budgetAfter } = await settle(JSON.stringify(usage));
		assert.equal(settlement, "observed_provider_usage");
		return [budgetAfter.settledGross, budgetAfter.settledNewTokens];
	};
	const cached = { prompt_tokens_details: { cached_tokens: 1_500 } };
	assert.deepEqual(await charge({ prompt_tokens: 2_000, completion_tokens: 10 }), [2_010, 2_010]);
	// Case 7b stays open: this total does not show where the cache is, so it is charged as outside.
	assert.deepEqual(await charge({ prompt_tokens: 2_000, completion_tokens: 10, total_tokens: 2_010, ...cached }), [3_510, 2_010]);
	assert.deepEqual(await charge({ prompt_tokens: 2_000, completion_tokens: 10, total_tokens: 3_510, ...cached }), [3_510, 2_010]);
	assert.deepEqual(await charge({ prompt_tokens: 2_000, completion_tokens: null, total_tokens: null }).catch(() => "refused"), "refused");
	// More cached than input: it cannot be inside, so it is charged as outside.
	assert.deepEqual(await charge({ prompt_tokens: 2_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 2_500 } }), [4_510, 2_010]);
});

test("only whole counts that add up can anchor the next request", () => {
	const whole = { input: 2_000, cached: 0, output: 10, total: 2_010 };
	const tokens = (change: object) => podaAnchorTokens({ ...whole, ...change }, 8_000, null, 5);
	assert.equal(tokens({}), 2_000);
	for (const [name, change] of Object.entries({
		"no total": { total: undefined },
		"null total": { total: null },
		"fraction": { input: 2_000.5, total: 2_010.5 },
		"negative output": { output: -10, total: 1_990 },
		"fraction of output": { output: 10.5, total: 2_010.5 },
		"infinite input": { input: Infinity, total: Infinity },
		"infinite output": { output: Infinity, total: Infinity },
		"NaN cached part": { cached: Number.NaN },
		"negative written part": { cacheWrite: -1 },
		"fraction of written part": { cacheWrite: 0.5 },
	})) assert.equal(tokens(change), null, name);
});

const WHOLE = '{"prompt_tokens":2000,"completion_tokens":10,"total_tokens":2010}';
const reservationOf = (record: Settled) => [record.reservation.gross, record.reservation.gross];
const budget = (record: Settled) => [record.budgetAfter.settledGross, record.budgetAfter.settledNewTokens];

test("a cancelled answer is charged by its report only when [DONE] follows it", async () => {
	const [finished] = await run([{ lines: usageLines(WHOLE, true), cancel: true }]);
	assert.equal(finished.settlement, "observed_provider_usage");
	assert.deepEqual(budget(finished), [2_010, 2_010]);
	const [cut] = await run([{ lines: [event(",\"usage\":" + WHOLE), event(',"choices":[{"delta":{"content":"more"}}]')], cancel: true }]);
	assert.equal(cut.settlement, "conservative_reservation_charge");
	assert.deepEqual(budget(cut), reservationOf(cut));
});

test("contradictions between events and anything generated after the report charge the whole reservation", async (t) => {
	const cases: Record<string, readonly string[]> = {
		"a 2,010 report then a 1-token report": [event(`,"usage":${WHOLE}`), event(',"usage":{"prompt_tokens":1,"completion_tokens":0,"total_tokens":1}'), "[DONE]"],
		"input and output in separate events": [event(',"usage":{"prompt_tokens":2000}'), event(',"usage":{"completion_tokens":10}'), "[DONE]"],
		"cached values that change": [
			event(',"usage":{"prompt_tokens":2000,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":0}}'),
			event(',"usage":{"prompt_tokens":2000,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":1500}}'),
			"[DONE]",
		],
		"text after the report": [event(`,"usage":${WHOLE}`), event(',"choices":[{"delta":{"content":"more text"}}]'), "[DONE]"],
		"tool arguments after the report": [event(`,"usage":${WHOLE}`), event(',"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]'), "[DONE]"],
		"another response mixed in": [event(`,"usage":${WHOLE}`), '{"id":"other","model":"poda-model","choices":[]}', "[DONE]"],
		"abundant text, then an identical copy of the report": [event(`,"usage":${WHOLE}`), event(`,"choices":[{"delta":{"content":"${"x".repeat(20_000)}"}}]`), event(`,"usage":${WHOLE}`), "[DONE]"],
		"tool arguments inside the event that repeats the report": [event(`,"usage":${WHOLE}`), `{"id":"x","model":"poda-model","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}],"usage":${WHOLE}}`, "[DONE]"],
		"data after [DONE]": [event(`,"usage":${WHOLE}`), "[DONE]", event(`,"usage":${WHOLE}`)],
	};
	for (const [name, lines] of Object.entries(cases)) {
		await t.test(name, async () => {
			const [record] = await run([{ lines }]);
			assert.equal(record.settlement, "conservative_usage_unobserved");
			assert.equal(record.usageReport?.usable, false);
			assert.deepEqual(budget(record), reservationOf(record));
		});
	}
});

test("cumulative and incremental counting are read as configured", async () => {
	const report = (input: number, output: number) => event(`,"usage":{"prompt_tokens":${input},"completion_tokens":${output},"total_tokens":${input + output}}`);
	const text = event(',"choices":[{"delta":{"content":"x"}}]');
	const [cumulative] = await run([{ lines: [report(2_000, 4), text, report(2_000, 10), "[DONE]"] }], { usageReading: { counting: "cumulative" } });
	assert.deepEqual([cumulative.settlement, ...budget(cumulative)], ["observed_provider_usage", 2_010, 2_010]);
	const [incremental] = await run([{ lines: [report(2_000, 4), text, report(0, 6), "[DONE]"] }], { usageReading: { counting: "incremental" } });
	assert.deepEqual([incremental.settlement, ...budget(incremental)], ["observed_provider_usage", 2_010, 2_010]);
	// The same answer, read as one report, is a contradiction.
	const [single] = await run([{ lines: [report(2_000, 4), text, report(2_000, 10), "[DONE]"] }]);
	assert.equal(single.settlement, "conservative_usage_unobserved");
});

test("a cache profile discounts the cached part until an answer contradicts it", async () => {
	const profile = { semantics: "inside_input", provenance: "test", measuredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
	const cachedInside = event(',"usage":{"prompt_tokens":2000,"completion_tokens":10,"total_tokens":2010,"prompt_tokens_details":{"cached_tokens":1500}}');
	const cachedOutside = event(',"usage":{"prompt_tokens":2000,"completion_tokens":10,"total_tokens":3510,"prompt_tokens_details":{"cached_tokens":1500}}');
	const [first, second, third] = await run(
		[{ lines: [cachedInside, "[DONE]"] }, { lines: [cachedOutside, "[DONE]"] }, { lines: [cachedInside, "[DONE]"] }],
		{ usageReading: { cacheProfile: profile } },
	);
	assert.deepEqual(budget(first), [2_010, 510]);
	assert.equal(first.usageReport?.cacheMeaning, "inside");
	assert.deepEqual(budget(second), [2_010 + 3_510, 510 + 2_010]);
	assert.ok(second.usageReport?.profileEnded, "the answer that contradicts the profile ends it");
	// After that, the same report as the first is charged conservatively.
	assert.deepEqual(budget(third), [2_010 + 3_510 + 3_510, 510 + 2_010 + 2_010]);
	assert.equal(third.usageReport?.cacheMeaning, "unknown");
});

test("a charge that would leave exact integers stops the budget instead of rounding it", async () => {
	const max = Number.MAX_SAFE_INTEGER;
	const huge = (input: number) => [event(`,"usage":{"prompt_tokens":${input},"completion_tokens":0,"total_tokens":${input}}`), "[DONE]"];
	const [first, second, third] = await run([{ lines: huge(max - 200_000) }, { lines: huge(max - 10) }, { lines: huge(1) }], { maxGrossTokens: max });
	assert.equal(first.budgetAfter.settledGross, max - 200_000);
	// The second charge does not fit: the figure stays exact and nothing more is admitted.
	assert.equal(second.budgetAfter.settledGross, max - 200_000);
	assert.ok(Number.isSafeInteger(second.budgetAfter.settledGross));
	assert.deepEqual([third.status, third.reason], ["rejected", "budget_accounting_unsafe"]);
});
