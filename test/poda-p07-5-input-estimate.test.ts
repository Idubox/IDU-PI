import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	estimatePodaInputTokens,
	planPodaInputTokens,
	podaAddedInputTokens,
	podaAnchorTokens,
	validatePodaInputReservation,
	type PodaInputReservationProfile,
} from "../src/poda/p07-5-input-estimate.js";
import { P07_5_BROKER_SCRIPT } from "../src/poda/p07-5-operational-broker.js";
import { evaluatePodaPauseStrategy, podaAuthorizedMaxBodyBytes, podaSessionRoomBytes } from "../src/poda/p07-5-working-context.js";

const PROFILE: PodaInputReservationProfile = { profileId: "anchored-strict", model: "poda-fake-chat", provenance: "test" };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const base = {
	model: "poda-fake-chat",
	stream: true,
	messages: [{ role: "system", content: "rules" }, { role: "user", content: "word ".repeat(1_600) }] as Record<string, unknown>[],
	tools: [{ type: "function", function: { name: "read" } }] as unknown[],
};
const more = (...messages: Record<string, unknown>[]) => ({ ...base, messages: [...base.messages, ...messages] });
const added = (previous: unknown, next: unknown) => podaAddedInputTokens(JSON.stringify(previous), JSON.stringify(next), 24);

test("without an anchor every byte reserves one token, as before", () => {
	assert.deepEqual(estimatePodaInputTokens(20_848, null, 3), { tokens: 20_848, basis: "byte_ceiling" });
	assert.equal(podaAuthorizedMaxBodyBytes(31_691, 4_096), 20_552);
	assert.equal(podaAuthorizedMaxBodyBytes(31_691, 4_096, true), 27_403);
});

test("an anchor never raises the reservation, and never takes it under a third of the body", () => {
	assert.deepEqual(estimatePodaInputTokens(21_000, { inputTokens: 5_800, addedTokens: 1_500 }, 3), { tokens: 7_300, basis: "observed_anchor" });
	assert.deepEqual(estimatePodaInputTokens(3_000, { inputTokens: 5_200, addedTokens: 1_500 }, 3), { tokens: 3_000, basis: "byte_ceiling" });
	assert.deepEqual(estimatePodaInputTokens(21_000, { inputTokens: 4_300, addedTokens: 10 }, 3), { tokens: 7_000, basis: "observed_anchor" });
	assert.equal(planPodaInputTokens(21_000, { inputTokens: 5_800, bodyBytes: 19_500 }), 7_300);
	// A smaller plan is another request.
	assert.equal(planPodaInputTokens(19_000, { inputTokens: 5_800, bodyBytes: 19_500 }), 19_000);
});

test("new text messages count one token for every byte, and the arguments of a tool call count their tags too", () => {
	const user = { role: "user", content: "añ€" };
	assert.equal(added(base, more(user)), bytes(user) + 1);
	assert.equal(added(base, base), 0);
	const call = (args: string) => ({ role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: args } }] });
	assert.equal(added(base, more(call('{"a":1,"b":2}'))), bytes(call('{"a":1,"b":2}')) + 1 + 48);
	assert.equal(added(base, more(call("{}"))), bytes(call("{}")) + 1);
	const parts = { role: "tool", tool_call_id: "1", content: [{ type: "text", text: "done" }] };
	assert.equal(added(base, more(call("{}"), parts)), bytes(call("{}")) + bytes(parts) + 2);
	assert.equal(added(base, more(call("not json"))), bytes(call("not json")) + 1 + 24);
});

test("anything that is not the same request with more text messages has no anchor", () => {
	const user = { role: "user", content: "more" };
	const long = more({ role: "assistant", content: "answer", reasoning_content: "long reasoning" }, user);
	const cases: Record<string, [unknown, unknown]> = {
		"last turn removed": [long, { ...long, messages: long.messages.slice(0, -1) }],
		"middle turn removed": [long, { ...long, messages: long.messages.filter((_, i) => i !== 2) }],
		"old message edited": [base, { ...base, messages: [base.messages[0], { role: "user", content: "word" }, user] }],
		"text added to the last message": [base, { ...base, messages: [base.messages[0], { role: "user", content: `${String(base.messages[1]!.content)}x` }] }],
		"message in front": [base, { ...base, messages: [user, ...base.messages] }],
		"another model": [base, { ...more(user), model: "another" }],
		"tools added": [{ ...base, tools: [] }, more(user)],
		"no tools": [{ ...base, tools: undefined }, { ...more(user), tools: undefined }],
		"another tool": [base, { ...more(user), tools: [...base.tools, { type: "function", function: { name: "write" } }] }],
		"another parameter": [base, { ...more(user), reasoning_effort: "max" }],
		"an image": [base, more({ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid/a.png" } }] })],
		"another role": [base, more({ role: "system", content: "x" })],
		"a field that the template may write": [base, more({ ...user, tools: base.tools })],
		"a tool call without text arguments": [base, more({ role: "assistant", content: "", tool_calls: [{ function: { name: "read", arguments: {} } }] })],
		"no messages": [{ ...base, messages: [] }, more(user)],
	};
	for (const [name, [previous, next]] of Object.entries(cases)) assert.equal(added(previous, next), null, name);
	assert.equal(podaAddedInputTokens("{", JSON.stringify(base), 24), null);
});

test("a report that cannot be whole anchors nothing", () => {
	const whole = { input: 2_000, cached: 0, output: 10, total: 2_010 };
	const tokens = (change: object) => podaAnchorTokens({ ...whole, ...change }, 8_000, null, 5);
	assert.equal(tokens({}), 2_000);
	for (const [name, change] of Object.entries({
		"no input": { input: null },
		"input of zero": { input: 0, total: 10 },
		"not a number": { input: Number.NaN },
		"too few for the body": { input: 1_599, total: 1_609 },
		"no cached part": { cached: null },
		"more cached than input": { cached: 2_001 },
		"no output": { output: null },
		"total of something else": { total: 3_010 },
		"no total": { total: undefined },
	})) assert.equal(tokens(change), null, name);
	assert.equal(podaAnchorTokens(whole, 8_000, { reportedTokens: 2_001, ceiling: 9_000 }, 5), null, "it shrinks");
});

test("a cached part counts twice until the report proves that it was already inside", () => {
	const report = { input: 6_500, cached: 5_200, output: 10, total: 6_510 };
	assert.equal(podaAnchorTokens(report, 23_000, null, 5), 11_700);
	const previous = (ceiling: number) => ({ reportedTokens: 5_300, ceiling });
	// 6,500 and 5,200 apart would be more than the request can have.
	assert.equal(podaAnchorTokens(report, 23_000, previous(9_900), 5), 6_500);
	assert.equal(podaAnchorTokens(report, 23_000, previous(11_700), 5), 11_700);
	// What was written to the cache may be apart too, and it is small enough to fit.
	assert.equal(podaAnchorTokens({ ...report, cacheWrite: 900 }, 23_000, previous(9_900), 5), 12_600);
});

test("a profile is refused for another model or without provenance", () => {
	assert.deepEqual(validatePodaInputReservation(PROFILE, "poda-fake-chat"), []);
	assert.equal(validatePodaInputReservation(PROFILE, "another-model").length, 1);
	assert.equal(validatePodaInputReservation({ ...PROFILE, provenance: " " }, "poda-fake-chat").length, 1);
});

test("the room and the pause strategy of the controller count an anchor only when the mission has one", () => {
	const room = { nextRequestBytes: 12_000, watermarkBytes: null, remainingTokens: 25_000, minimumUsefulOutputTokens: 4_096 };
	assert.equal(podaSessionRoomBytes(room), 4_700);
	assert.equal(podaSessionRoomBytes({ ...room, anchoring: true }), 12_700);
	assert.equal(podaSessionRoomBytes({ ...room, anchoring: true, watermarkBytes: 13_000 }), 1_000);
	const pause = {
		pausedBodyBytes: 25_000,
		watermarkBytes: null,
		minimumUsefulOutputTokens: 4_096,
		remainingNewTokens: 24_000,
		remainingGrossTokens: 100_000,
		firstRequestBytes: 12_000,
		pendingContextBytes: 4_000,
		recoveredBytes: 10,
		pendingUnitBodyBytes: [],
	};
	assert.equal(evaluatePodaPauseStrategy(pause).proceed, false);
	assert.equal(evaluatePodaPauseStrategy({ ...pause, anchoring: true }).proceed, true);
});

test("a served model other than the expected one anchors nothing", () => {
	// The scripted upstream always serves the expected model, so this runs the function of the broker itself.
	const from = P07_5_BROKER_SCRIPT.indexOf("const INPUT_RESERVATION =");
	const source = P07_5_BROKER_SCRIPT.slice(from, P07_5_BROKER_SCRIPT.indexOf("function buildInputAdmission(raw)"));
	const observe = new Function("CONFIG", `${source}; return (model) => observeInput("x".repeat(8000), { ceiling: 8064, anchor: null }, { input: 2000, cached: 0, output: 1, total: 2001, model }, "r");`)({
		inputReservation: PROFILE,
		expectedModel: "expected",
	}) as (model: string | null) => unknown;
	assert.deepEqual(observe("expected"), { anchorTokens: 2_000 });
	assert.deepEqual(observe("another"), { anchorTokens: null });
	assert.deepEqual(observe(null), { anchorTokens: null });
});

test("a report that declares two different cached parts anchors nothing", () => {
	const from = P07_5_BROKER_SCRIPT.indexOf("const INPUT_RESERVATION =");
	const observeSource = P07_5_BROKER_SCRIPT.slice(from, P07_5_BROKER_SCRIPT.indexOf("function buildInputAdmission(raw)"));
	const parser = P07_5_BROKER_SCRIPT.indexOf("function extractUsageFromSse(raw)");
	const parserSource = P07_5_BROKER_SCRIPT.slice(parser, P07_5_BROKER_SCRIPT.indexOf("function sanitizeTransportReason("));
	const observe = new Function("CONFIG", `${observeSource}; ${parserSource}; return (usage) => observeInput("x".repeat(9061), { ceiling: 3329, anchor: { reportedTokens: 2300 } }, extractUsageFromSse("data: " + JSON.stringify({ model: "expected", usage }) + "\\n\\n"), "r");`)({
		inputReservation: PROFILE,
		expectedModel: "expected",
	}) as (usage: object) => unknown;
	const usage = { prompt_tokens: 2_765, completion_tokens: 10, total_tokens: 2_775, prompt_tokens_details: { cached_tokens: 500 } };
	// 500 apart would be 3,265, which the request can have. The second field must not hide it.
	assert.deepEqual(observe(usage), { anchorTokens: 3_265 });
	assert.deepEqual(observe({ ...usage, cache_read_input_tokens: 500 }), { anchorTokens: 3_265 });
	assert.deepEqual(observe({ ...usage, cache_read_input_tokens: 0 }), { anchorTokens: null });
	assert.deepEqual(observe({ ...usage, prompt_tokens_details: { cached_tokens: 0 }, cache_read_input_tokens: 500 }), { anchorTokens: null });
});

const TOKEN = "test-capability-token-0123456789";
type Usage = { input: number; cached?: number; output?: number };

/** Runs the real broker script on this machine with a scripted upstream, and sends it one body after another. */
async function withBroker(
	options: { readonly inputs: readonly Usage[]; readonly profile?: boolean; readonly maxNewTokens?: number },
	run: (send: (body: unknown) => Promise<Record<string, any>>) => Promise<void>,
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "poda-input-estimate-"));
	const paths = { config: join(dir, "config.json"), state: join(dir, "state"), control: join(dir, "control") };
	mkdirSync(paths.control);
	writeFileSync(join(paths.control, "commands.jsonl"), "");
	const port = await new Promise<number>((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port: free } = server.address() as { port: number };
			server.close(() => resolve(free));
		});
	});
	writeFileSync(paths.config, JSON.stringify({
		missionId: "estimate", sessionId: "s", executionId: "e", expectedModel: "poda-fake-chat", modelMaxTokens: 256, port,
		tokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
		tokenExpiresAtEpochMs: Date.now() + 60_000,
		deadlineEpochMs: Date.now() + 60_000,
		requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 20 },
		budget: { maxGrossTokens: 400_000, maxNewTokens: options.maxNewTokens ?? 200_000 },
		upstream: { mode: "fake_script" },
		script: options.inputs.map((usage) => ({ type: "message", text: "ok", usage: { cached: 0, output: 10, ...usage } })),
		...(options.profile === false ? {} : { inputReservation: PROFILE }),
	}));
	writeFileSync(join(dir, "broker.cjs"), P07_5_BROKER_SCRIPT);
	const child = spawn(process.execPath, [join(dir, "broker.cjs")], {
		env: { ...process.env, PODA_BROKER_CONFIG: paths.config, PODA_BROKER_STATE: paths.state, PODA_BROKER_CONTROL: paths.control },
		stdio: ["ignore", "pipe", "inherit"],
	});
	const closed = new Promise((resolve) => child.once("close", resolve));
	const until = async (done: () => boolean) => {
		for (let attempt = 0; attempt < 400; attempt += 1) {
			if (done()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error("condition not met in time");
	};
	const records = (): string[] => {
		const path = join(paths.state, "accounting.jsonl");
		return existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1) : [];
	};
	let sent = 0;
	let log = "";
	child.stdout.on("data", (chunk) => { log += String(chunk); });
	try {
		await until(() => log.includes("PODA_BROKER_READY"));
		await run(async (body) => {
			const response = await fetch(`http://127.0.0.1:${port}/provider/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
				body: JSON.stringify(body),
			});
			await response.text();
			// The broker writes its record after the answer ends.
			sent += 1;
			await until(() => records().length === sent);
			return JSON.parse(records().at(-1)!) as Record<string, any>;
		});
	} finally {
		child.kill("SIGKILL");
		await closed;
		rmSync(dir, { recursive: true, force: true });
	}
}
const reply = { role: "assistant", content: "ok" };
const ask = (content: string) => ({ role: "user", content });
const atCeiling = (record: Record<string, any>) => assert.equal(record.inputAdmission.ceiling, record.bodyBytes + 64);

test("the broker keeps its reservation and its evidence when the mission has no profile", async () => {
	await withBroker({ inputs: [{ input: 2_800 }, { input: 2_900 }], profile: false }, async (send) => {
		await send(base);
		const second = await send(more(reply, ask("more")));
		atCeiling(second);
		assert.equal("basis" in second.inputAdmission, false);
	});
});

test("the broker reserves the reported input and what was added, and another session starts again from its bytes", async () => {
	await withBroker({ inputs: [{ input: 2_800 }, { input: 2_900 }, { input: 2_900 }, { input: 2_900 }] }, async (send) => {
		const first = await send(base);
		atCeiling(first);
		assert.equal(first.inputAdmission.basis, "byte_ceiling");
		const second = await send(more(reply, ask("more")));
		assert.equal(second.inputAdmission.basis, "observed_anchor");
		assert.equal(second.inputAdmission.ceiling, 2_800 + bytes(reply) + 1 + bytes(ask("more")) + 1 + 64);
		assert.ok(second.reservation.newTokens >= second.inputAdmission.ceiling);
		atCeiling(await send({ ...base, messages: [base.messages[0], ask("other ".repeat(1_600))] }));
		// The first session again: its anchor is gone, because only the last request sent can be one.
		atCeiling(await send(more(reply, ask("more"), reply, ask("again"))));
	});
});

test("after one input above its reservation, every request reserves one token for every byte", async () => {
	await withBroker({ inputs: [{ input: 2_800 }, { input: 7_000 }, { input: 2_900 }, { input: 2_900 }] }, async (send) => {
		await send(base);
		const second = await send(more(reply, ask("more")));
		assert.ok(second.usage.input > second.inputAdmission.ceiling);
		const third = await send(more(reply, ask("more"), reply, ask("again")));
		atCeiling(third);
		assert.equal(second.anchorTokens, null);
		assert.deepEqual(third.inputAdmission.breach, { requestId: second.requestId, observed: 7_000, reserved: second.inputAdmission.ceiling });
		atCeiling(await send(more(reply, ask("more"), reply, ask("again"), reply, ask("last"))));
	});
});

test("a report that cannot be whole anchors nothing, and neither does one that shrinks", async () => {
	await withBroker({ inputs: [{ input: 900 }, { input: 2_900 }] }, async (send) => {
		await send(base);
		atCeiling(await send(more(reply, ask("more"))));
	});
	await withBroker({ inputs: [{ input: 2_800 }, { input: 2_700 }, { input: 2_900 }] }, async (send) => {
		await send(base);
		assert.equal((await send(more(reply, ask("more")))).inputAdmission.basis, "observed_anchor");
		atCeiling(await send(more(reply, ask("more"), reply, ask("again"))));
	});
});

test("the broker publishes its anchor, and a cached part that may be missing is added to it", async () => {
	// The second report leaves its cached part out: the real input is 3,200.
	await withBroker({ inputs: [{ input: 2_800 }, { input: 2_900, cached: 300 }, { input: 2_950 }] }, async (send) => {
		assert.equal((await send(base)).anchorTokens, 2_800);
		const second = await send(more(reply, ask("y".repeat(900))));
		assert.equal(second.anchorTokens, 3_200);
		const third = await send(more(reply, ask("y".repeat(900)), reply, ask("again")));
		assert.equal(third.inputAdmission.ceiling, 3_200 + bytes(reply) + 1 + bytes(ask("again")) + 1 + 64);
	});
	await withBroker({ inputs: [{ input: 2_800 }], profile: false }, async (send) => {
		assert.equal("anchorTokens" in (await send(base)), false);
	});
});

test("with an anchor the budget still refuses a request before it is sent", async () => {
	await withBroker({ inputs: [{ input: 2_800 }], maxNewTokens: 8_900 }, async (send) => {
		assert.equal((await send(base)).status, "completed");
		const second = await send(more(reply, ask("z".repeat(3_400))));
		assert.equal(second.inputAdmission.basis, "observed_anchor");
		assert.equal(second.reason, "budget_exceeded");
	});
});
