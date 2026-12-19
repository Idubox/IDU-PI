/**
 * Generative, seeded tests of the broker's reservations against an independent reference model (I5, I6, I7).
 *
 * The reference model knows nothing of the broker's code. It decides, for each request, from what the provider side
 * did, what the request may cost:
 *   - never sent (the provider never received a complete request): released, cost 0;
 *   - sent, with a complete and valid usage report: confirmed cost, the report's own figures;
 *   - sent, with anything else (reset, error status, no report, cancellation, deadline): imputed cost, the whole
 *     reservation, because the provider may have billed it.
 * The broker's reservation size is its own decision; the model only checks how that reservation is used.
 *
 * Replay one case with PODA_MODEL_SEED=<seed>. Run more with PODA_MODEL_RUNS=<n>.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P07_5_BROKER_SCRIPT, recoverPodaBrokerState } from "../src/poda/p07-5-operational-broker.js";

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

/** What the provider side does with one request. */
export type Outcome =
	| { kind: "never_sent" }
	| { kind: "reset_after_body" }
	| { kind: "error_status" }
	| { kind: "valid"; prompt: number; completion: number }
	| { kind: "no_report" }
	| { kind: "cancel_before_report" }
	| { kind: "stall_until_deadline" };

type Expected = { kind: "released" } | { kind: "confirmed"; gross: number } | { kind: "imputed" };

/** The reference model: what a request may cost, from what happened to it, never from the broker's code. */
export function expectedCost(outcome: Outcome): Expected {
	switch (outcome.kind) {
		case "never_sent":
			return { kind: "released" };
		case "valid":
			return { kind: "confirmed", gross: outcome.prompt + outcome.completion };
		default:
			return { kind: "imputed" };
	}
}

/** Seeded generator (mulberry32): the same seed gives the same case. */
function random(seed: number) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return { int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] };
}

interface Case {
	readonly seed: number;
	readonly maxGross: number;
	readonly concurrency: number;
	/** Waves of requests sent together. A stall, when present, is alone in the last wave. */
	readonly waves: readonly (readonly Outcome[])[];
}

function generate(seed: number): Case {
	const r = random(seed);
	const kinds = ["never_sent", "reset_after_body", "error_status", "valid", "valid", "no_report", "cancel_before_report"] as const;
	const outcome = (): Outcome => {
		const kind = r.pick(kinds);
		return kind === "valid" ? { kind, prompt: r.int(1, 2_000), completion: r.int(0, 256) } : { kind };
	};
	const concurrency = r.int(1, 3);
	const waves: Outcome[][] = [];
	for (let w = r.int(1, 4); w > 0; w -= 1) {
		const wave = Array.from({ length: r.int(1, concurrency) }, outcome);
		// The proxy cannot tell concurrent requests apart, so a request that is never sent goes alone in its wave.
		for (const o of wave.filter((o) => o.kind === "never_sent")) waves.push([o]);
		const rest = wave.filter((o) => o.kind !== "never_sent");
		if (rest.length > 0) waves.push(rest);
	}
	if (r.int(0, 4) === 0) waves.push([{ kind: "stall_until_deadline" }]);
	// Room for one to four reservations of about 8.3k tokens: some requests are refused, some fit.
	return { seed, maxGross: r.int(9_000, 36_000), concurrency, waves };
}

type Rec = {
	status: string; httpStatus?: number; reason?: string; settlement?: string; requestSent?: boolean; bodyBytes?: number;
	reservation?: { gross: number; newTokens: number }; budgetAfter?: { settledGross: number; settledNewTokens: number };
	usage?: { gross: number; newTokens?: number };
};

const event = (fields: string) => `data: {"id":"x","model":"${MODEL}","choices":[]${fields}}\n\n`;
const content = event(`,"choices":[{"index":0,"delta":{"content":"hello"}}]`);

/**
 * Negative controls: PODA_MODEL_MUTANT breaks the broker on purpose, and the model must notice.
 *   release_sent: a request that was sent and failed is released instead of charged (an undercharge, I7);
 *   double_budget: the final admission check allows twice the budget (the earlier output clamp still holds: no breach);
 *   forget_reservations: open reservations are not counted, so concurrent requests are admitted past the budget (I6).
 */
const MUTANTS: Record<string, [string, string][]> = {
	release_sent: [["const charged = handedOff;", "const charged = false;"]],
	double_budget: [
		["if (settled.gross + reserved.gross + reservation.gross > CONFIG.budget.maxGrossTokens) {", "if (settled.gross + reserved.gross + reservation.gross > 2 * CONFIG.budget.maxGrossTokens) {"],
		["if (settled.newTokens + reserved.newTokens + reservation.newTokens > CONFIG.budget.maxNewTokens) {", "if (settled.newTokens + reserved.newTokens + reservation.newTokens > 2 * CONFIG.budget.maxNewTokens) {"],
	],
	forget_reservations: [["reserved.gross += reservation.gross;\n  reserved.newTokens += reservation.newTokens;", ""]],
};
function brokerScript(): string {
	const mutant = process.env.PODA_MODEL_MUTANT;
	if (!mutant) return P07_5_BROKER_SCRIPT;
	let script = P07_5_BROKER_SCRIPT;
	for (const [from, to] of MUTANTS[mutant] ?? [["(unknown mutant)", ""]]) {
		assert.ok(script.includes(from), `mutant ${mutant} does not apply to this broker: ${from}`);
		script = script.replace(from, to);
	}
	return script;
}

/** A request carries its index in its size, so the provider and the ledger can tell requests apart. */
const bodyFor = (index: number) => JSON.stringify({ model: MODEL, stream: true, max_tokens: 256, messages: [{ role: "user", content: "x".repeat(8_000 + index) }] });
const indexOfBody = (bytes: number) => bytes - Buffer.byteLength(bodyFor(0));

interface Run {
	readonly records: Rec[];
	/** Every status the broker wrote while the case ran. */
	readonly statuses: { settledGross: number; reservedGross: number; maxGrossTokens: number }[];
}

async function runCase(c: Case, options: { killWhile?: (index: number) => boolean; afterStop?: (stateDir: string) => void } = {}): Promise<Run> {
	const outcomes = c.waves.flat();
	const dir = mkdtempSync(join(tmpdir(), "poda-model-"));
	const hasStall = outcomes.some((o) => o.kind === "stall_until_deadline");
	const deadline = Date.now() + (hasStall ? 6_000 : 60_000);
	const provider = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const sent = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: { content: string }[] };
			const index = sent.messages[0].content.length - 8_000;
			const outcome = outcomes[index];
			const sse = () => res.writeHead(200, { "content-type": "text/event-stream" });
			switch (outcome.kind) {
				case "reset_after_body":
					return req.socket.destroy();
				case "error_status":
					res.writeHead(500, { "content-type": "application/json" });
					return res.end('{"error":"boom"}');
				case "valid":
					sse();
					return res.end(content + event(`,"usage":{"prompt_tokens":${outcome.prompt},"completion_tokens":${outcome.completion},"total_tokens":${outcome.prompt + outcome.completion}}`) + "data: [DONE]\n\n");
				case "no_report":
					sse();
					return res.end(content + "data: [DONE]\n\n");
				case "cancel_before_report":
				case "stall_until_deadline":
					sse();
					return void res.write(content);
				default:
					return res.end();
			}
		});
	});
	// The proxy decides "never sent" before any byte of the request reaches the provider.
	let refuseConnects = false;
	const proxy = createServer((socket: Socket) => socket.once("data", () => {
		if (refuseConnects) return void socket.destroy();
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
	writeFileSync(join(dir, "broker.cjs"), brokerScript());
	writeFileSync(paths.config, JSON.stringify({
		missionId: "m", sessionId: "s", executionId: "e", expectedModel: MODEL, modelMaxTokens: 256, port, script: [],
		tokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
		tokenExpiresAtEpochMs: deadline + 30_000, deadlineEpochMs: deadline,
		requestLimits: { maxBytes: 262_144, maxConcurrent: c.concurrency, maxRequests: 64 },
		budget: { maxGrossTokens: c.maxGross, maxNewTokens: c.maxGross },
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
		stdio: ["pipe", "pipe", "inherit"],
	});
	const closed = new Promise((resolve) => child.once("close", resolve));
	const statusPath = join(paths.state, "status.json");
	const statuses: Run["statuses"] = [];
	const sample = () => {
		try {
			const s = JSON.parse(readFileSync(statusPath, "utf8")) as { budget: { settledGross: number; reservedGross: number; maxGrossTokens: number } };
			statuses.push({ settledGross: s.budget.settledGross, reservedGross: s.budget.reservedGross, maxGrossTokens: s.budget.maxGrossTokens });
		} catch {
			// Not written yet, or being replaced.
		}
	};
	const sampler = setInterval(sample, 5);
	const accounting = join(paths.state, "accounting.jsonl");
	// Read while the broker still appends: only lines it has finished (up to the last newline) are records.
	const records = () => {
		if (!existsSync(accounting)) return [];
		const text = readFileSync(accounting, "utf8");
		return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Rec);
	};
	try {
		child.stdin.write("fake-credential\n");
		await Promise.race([new Promise((resolve) => child.stdout.once("data", resolve)), closed.then(() => Promise.reject(new Error("the broker did not start")))]);
		let index = 0;
		for (const wave of c.waves) {
			refuseConnects = wave[0].kind === "never_sent";
			await Promise.all(wave.map(async (outcome) => {
				const mine = index++;
				const abort = new AbortController();
				try {
					const response = await fetch(`http://127.0.0.1:${port}/provider/v1/chat/completions`, {
						method: "POST", body: bodyFor(mine), signal: abort.signal, headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
					});
					if (options.killWhile?.(mine) && response.status === 200) {
						await response.body!.getReader().read();
						child.kill("SIGKILL");
						return;
					}
					if (outcome.kind === "cancel_before_report" && response.status === 200) {
						await response.body!.getReader().read();
						abort.abort();
					} else await response.text();
				} catch {
					// A cancelled or reset request ends here; its settlement is read from the ledger.
				}
			}));
			if (child.exitCode !== null || child.signalCode !== null) break;
			// Every request of the wave is settled before the next wave.
			for (let attempt = 0; records().length < index && attempt < 600; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
		}
		sample();
		return { records: records(), statuses };
	} finally {
		clearInterval(sampler);
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await closed;
		proxy.close();
		provider.closeAllConnections();
		try {
			options.afterStop?.(paths.state);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}

/** Compares one run with the reference model and returns every disagreement. */
function check(c: Case, run: Run): string[] {
	const outcomes = c.waves.flat();
	const problems: string[] = [];
	const byIndex = new Map<number, Rec[]>();
	for (const rec of run.records) {
		if (typeof rec.bodyBytes !== "number") continue;
		const index = indexOfBody(rec.bodyBytes);
		byIndex.set(index, [...(byIndex.get(index) ?? []), rec]);
	}
	let confirmed = 0;
	let imputed = 0;
	outcomes.forEach((outcome, index) => {
		const recs = byIndex.get(index) ?? [];
		// I5: one settlement per request, never two, never none.
		if (recs.length !== 1) return problems.push(`#${index} ${outcome.kind}: ${recs.length} ledger rows (I5)`);
		const rec = recs[0];
		if (rec.reason === "budget_exceeded") {
			if (rec.settlement && rec.settlement !== "not_admitted") problems.push(`#${index}: refused but settled as ${rec.settlement}`);
			return;
		}
		const reservation = rec.reservation?.gross ?? NaN;
		const charged = (rec.usage?.gross ?? NaN);
		const want = expectedCost(outcome);
		if (want.kind === "released") {
			if (rec.requestSent !== false || charged !== 0) problems.push(`#${index} never sent: requestSent=${rec.requestSent} charged=${charged} (${rec.settlement})`);
		} else if (want.kind === "confirmed") {
			if (rec.requestSent !== true || charged !== want.gross) problems.push(`#${index} valid: charged ${charged}, the report says ${want.gross} (${rec.settlement})`);
			confirmed += charged;
		} else {
			// I7: a request that may have been billed, with no valid report, costs its whole reservation.
			if (rec.requestSent !== true || charged !== reservation) problems.push(`#${index} ${outcome.kind}: charged ${charged} of a reservation of ${reservation} (${rec.settlement}, I7)`);
			imputed += charged;
		}
	});
	// I6: at no moment do settled spend and open reservations exceed the budget.
	for (const s of run.statuses) {
		if (s.settledGross + s.reservedGross > s.maxGrossTokens) problems.push(`status settled ${s.settledGross} + reserved ${s.reservedGross} > ${s.maxGrossTokens} (I6)`);
	}
	for (const s of run.statuses) if (s.reservedGross < 0) problems.push(`status reserved ${s.reservedGross} < 0`);
	const last = run.records.filter((rec) => rec.budgetAfter).at(-1)?.budgetAfter?.settledGross ?? 0;
	if (last > c.maxGross) problems.push(`final spend ${last} > budget ${c.maxGross} (I6)`);
	if (last !== confirmed + imputed) problems.push(`final spend ${last} != confirmed ${confirmed} + imputed ${imputed}`);
	return problems;
}

const SEEDS = process.env.PODA_MODEL_SEED
	? [Number(process.env.PODA_MODEL_SEED)]
	: Array.from({ length: Number(process.env.PODA_MODEL_RUNS ?? 40) }, (_, i) => 20261218 + i);

test("reservations follow the reference model: released, confirmed or imputed, never over the budget (I5, I6, I7)", { timeout: 900_000 }, async () => {
	const failures: string[] = [];
	const tally: Record<string, number> = {};
	const settlements: Record<string, number> = {};
	for (const seed of SEEDS) {
		const c = generate(seed);
		for (const o of c.waves.flat()) tally[o.kind] = (tally[o.kind] ?? 0) + 1;
		const run = await runCase(c);
		for (const rec of run.records) settlements[rec.reason === "budget_exceeded" ? "refused_over_budget" : String(rec.settlement)] = (settlements[rec.reason === "budget_exceeded" ? "refused_over_budget" : String(rec.settlement)] ?? 0) + 1;
		const problems = check(c, run);
		if (problems.length > 0) failures.push(`seed ${seed} (PODA_MODEL_SEED=${seed}): ${problems.join("; ")}`);
	}
	console.log(`reservation model: ${SEEDS.length} seeds, outcomes ${JSON.stringify(tally)}, settlements ${JSON.stringify(settlements)}`);
	assert.deepEqual(failures, []);
});

test("a broker that dies with a request in flight: recovery charges that reservation once, in full (R-1)", async () => {
	const c: Case = { seed: 0, maxGross: 30_000, concurrency: 1, waves: [[{ kind: "stall_until_deadline" }]] };
	let after: { journal: { type: string; id: string; gross: number; newTokens: number }[]; rows: Rec[]; totals: { gross: number; newTokens: number }[] } | null = null;
	const run = await runCase(c, {
		killWhile: () => true,
		afterStop: (state) => {
			// The real recovery, run several times on the state the dead broker left.
			const totals = [1, 2, 3].map(() => {
				const recovery = recoverPodaBrokerState(state);
				return { gross: recovery.settledGross, newTokens: recovery.settledNewTokens };
			});
			const read = <T>(name: string): T[] => (existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8") : "").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
			after = { journal: read("reservations.jsonl"), rows: read<Rec>("accounting.jsonl"), totals };
		},
	});
	assert.ok(run.statuses.some((status) => status.reservedGross > 0), "the request was admitted and in flight");
	const { journal, rows, totals } = after!;
	const reservations = journal.filter((e) => e.type === "reserved");
	assert.equal(reservations.length, 1, "one durable reservation");
	const reservation = reservations[0];
	assert.ok(journal.some((e) => e.type === "send_started" && e.id === reservation.id), "its send had started");
	const settlements = rows.filter((row) => typeof row.settlement === "string") as (Rec & { requestId: string })[];
	assert.equal(settlements.length, 1, "exactly one settlement after three recoveries");
	assert.equal(settlements[0].requestId, reservation.id, "the settlement belongs to that reservation");
	assert.equal(settlements[0].settlement, "recovered_imputed");
	assert.deepEqual({ gross: settlements[0].usage?.gross, newTokens: settlements[0].usage?.newTokens }, { gross: reservation.gross, newTokens: reservation.newTokens });
	for (const total of totals) assert.deepEqual(total, { gross: reservation.gross, newTokens: reservation.newTokens }, "every recovery reports the same settled total");
	const charged = settlements.reduce((sum, row) => sum + (row.usage?.gross ?? 0), 0);
	assert.equal(c.maxGross - charged, c.maxGross - reservation.gross, "remaining budget after recovery");
	assert.ok(reservation.gross > 0 && reservation.newTokens > 0);
});
