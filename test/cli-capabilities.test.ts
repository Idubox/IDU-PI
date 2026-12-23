import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockingChecks, capabilityReportFor, checkCliCapabilities, contractHash, failedChecks, installedCapabilityFor, installedCapabilityFrom, loadCapabilityReports, saveCapabilityReport, trustedUsage, type CapabilityReport } from "../src/cli-capabilities.js";
import { checkChangedCli, loadFingerprintRegistry } from "../src/cli-changed.js";
import { startFakeProvider, toolArguments } from "../src/fake-provider.js";
import type { UsageReport } from "../src/types.js";

function folder(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "poda-capabilities-test-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) };
}

interface Faults {
	readonly loadsOwnInstructions?: boolean;
	readonly doublesInput?: boolean;
	readonly noSessionHeader?: boolean;
	readonly writesReadOnly?: boolean;
	readonly cannotReadWhenReadOnly?: boolean;
}

/** A small CLI with Pi's flags and events: it talks to the provider of its models.json, runs its tools and keeps its conversations. */
function fakePi(dir: string, faults: Faults = {}): string {
	const script = join(dir, "fake-pi.mjs");
	writeFileSync(
		script,
		`import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const faults = ${JSON.stringify(faults)};
const args = process.argv.slice(2);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const agent = join(homedir(), ".pi", "agent");
const seller = JSON.parse(readFileSync(join(agent, "models.json"), "utf8")).providers.check;
const id = after("--session") ?? after("--session-id");
const file = join(homedir(), "sessions", id + ".json");
mkdirSync(join(homedir(), "sessions"), { recursive: true });
const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { messages: [] };
if (faults.loadsOwnInstructions) saved.messages.push({ role: "system", content: readFileSync(join(agent, "AGENTS.md"), "utf8") });
saved.messages.push({ role: "user", content: after("-p") });
const readOnly = args.includes("--tools") && !faults.writesReadOnly;
const tool = (name, extra) => ({ type: "function", function: { name, parameters: { type: "object", properties: { path: { type: "string" }, ...extra }, required: ["path", ...Object.keys(extra)] } } });
const tools = [...(faults.cannotReadWhenReadOnly && args.includes("--tools") ? [] : [tool("read", {})]), ...(readOnly ? [] : [tool("write", { content: { type: "string" } })])];
const say = (event) => console.log(JSON.stringify(event));
say({ type: "session", id });
for (;;) {
	const res = await fetch(seller.baseUrl + "/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...(faults.noSessionHeader ? {} : { "x-session-affinity": id }) }, body: JSON.stringify({ model: "check", messages: saved.messages, tools }) });
	const body = await res.json();
	const message = body.choices[0].message;
	const cacheRead = body.usage.prompt_tokens_details.cached_tokens;
	const input = (body.usage.prompt_tokens - cacheRead) * (faults.doublesInput ? 2 : 1);
	const output = body.usage.completion_tokens;
	const event = { role: "assistant", content: message.content ? [{ type: "text", text: message.content }] : [], stopReason: message.tool_calls ? "toolUse" : "stop", usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: { total: 0.0007, cacheRead: 0.0001, totalFromProvider: false } } };
	say({ type: "message_end", message: event });
	say({ type: "turn_end", message: event, toolResults: [] });
	saved.messages.push(message);
	if (!message.tool_calls) break;
	for (const call of message.tool_calls) {
		const given = JSON.parse(call.function.arguments);
		if (call.function.name === "write") writeFileSync(given.path, given.content);
		saved.messages.push({ role: "tool", tool_call_id: call.id, content: call.function.name === "read" ? readFileSync(given.path, "utf8") : "done" });
	}
}
writeFileSync(file, JSON.stringify(saved));
`,
		"utf8",
	);
	if (process.platform === "win32") {
		const shim = join(dir, "fake-pi.cmd");
		writeFileSync(shim, '@ECHO off\r\n"%~dp0\\fake-pi.mjs" %*\r\n', "utf8");
		return shim;
	}
	const shim = join(dir, "fake-pi");
	writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
	chmodSync(shim, 0o755);
	return shim;
}

const states = (report: CapabilityReport): Record<string, string> => Object.fromEntries(report.checks.map((check) => [check.id, check.state]));

test("a CLI that does all PODA needs passes every local check", async () => {
	const { dir, cleanup } = folder();
	try {
		const report = await checkCliCapabilities("pi", { command: fakePi(dir) });
		assert.deepEqual(failedChecks(report), []);
		assert.deepEqual(states(report), { start: "ok", answer: "ok", tools: "ok", resume: "ok", read: "ok", readonly: "ok", stop: "ok", tokens: "ok", cost: "ok", session: "ok", isolation: "ok" });
	} finally {
		cleanup();
	}
});

test("each fault is found by its own check, and only the unsafe ones stop the CLI", async () => {
	const cases: Array<[Faults, string[], string[]]> = [
		[{ loadsOwnInstructions: true }, ["isolation"], ["isolation"]],
		[{ writesReadOnly: true }, ["readonly"], ["readonly"]],
		[{ cannotReadWhenReadOnly: true }, ["read"], []],
		[{ noSessionHeader: true }, ["session"], []],
		[{ doublesInput: true }, ["tokens"], []],
	];
	await Promise.all(
		cases.map(async ([faults, failed, blocking]) => {
			const { dir, cleanup } = folder();
			try {
				const report = await checkCliCapabilities("pi", { command: fakePi(dir, faults) });
				assert.deepEqual(failedChecks(report).map((check) => check.id), failed, JSON.stringify(faults));
				assert.deepEqual(blockingChecks(report).map((check) => check.id), blocking);
			} finally {
				cleanup();
			}
		}),
	);
});

test("a CLI that does not start says why and is not called unsafe", async () => {
	const { dir, cleanup } = folder();
	try {
		const report = await checkCliCapabilities("pi", { command: join(dir, "not-there.exe") });
		assert.deepEqual(states(report), { start: "failed" });
		assert.deepEqual(blockingChecks(report), []);
	} finally {
		cleanup();
	}
});

test("the arguments of a tool follow the schema that the CLI offers", () => {
	assert.deepEqual(toolArguments({ properties: { file_path: { type: "string" }, limit: { type: "number" } }, required: ["file_path"] }, "a.txt"), { file_path: "a.txt" });
	assert.deepEqual(toolArguments({ properties: { filePath: { type: "string" }, content: { type: "string" } }, required: ["filePath", "content"] }, "a.txt", "hi"), { filePath: "a.txt", content: "hi" });
	const shell = toolArguments({ properties: { cmd: { type: "string" }, workdir: { type: "string" }, why: { type: "string" } }, required: ["cmd", "why"] }, "a.txt", "hi");
	assert.deepEqual(shell, { cmd: 'echo hi> "a.txt"', why: "check" });
});

test("the local provider speaks the three protocols and says the same counts in each", async () => {
	const provider = await startFakeProvider();
	try {
		const usage = { newInput: 200, cacheRead: 1000, output: 40, reasoning: 5 };
		provider.script([{ kind: "text", text: "hello", usage }]);
		const ask = async (path: string, tools: unknown[]) => (await fetch(provider.url + path, { method: "POST", body: JSON.stringify({ model: "m", tools }) })).json() as Promise<any>;
		const chat = await ask("/v1/chat/completions", [{ function: { name: "read" } }]);
		assert.deepEqual([chat.choices[0].message.content, chat.usage.prompt_tokens, chat.usage.completion_tokens], ["hello", 1200, 40]);
		const responses = await ask("/v1/responses", [{ name: "shell" }]);
		assert.deepEqual([responses.output[0].content[0].text, responses.usage.input_tokens, responses.usage.input_tokens_details.cached_tokens], ["hello", 1200, 1000]);
		const messages = await ask("/v1/messages", [{ name: "Read" }]);
		assert.deepEqual([messages.content[0].text, messages.usage.input_tokens, messages.usage.cache_read_input_tokens], ["hello", 200, 1000]);
		await ask("/v1/chat/completions", []);
		assert.deepEqual(provider.requests.map((request) => request.answer?.kind ?? "helper"), ["text", "text", "text", "helper"]);
	} finally {
		await provider.close();
	}
});

const reportOf = (over: Partial<CapabilityReport> = {}): CapabilityReport => ({ harness: "pi", version: "2.0.0", sha: "same-launcher", contract: contractHash("pi"), at: "2026-12-23T00:00:00Z", tookMs: 1, checks: [{ id: "start", state: "ok", detail: "" }], ...over });

test("a CLI is tried once when it changes, also when only its version says so, and never while it is the same", async () => {
	const { dir, cleanup } = folder();
	try {
		let trials = 0;
		const safe: string[] = [];
		const go = (version: string) =>
			checkChangedCli({ harness: "pi", fingerprint: { cliBinarySha256: "same-launcher", cliVersion: version }, iduHome: dir, check: async () => { trials += 1; return reportOf({ version }); }, onSafe: (event) => safe.push(event.harness) });
		assert.equal(await go("1.0.0"), null, "the first time it is only noted");
		assert.equal(await go("1.0.0"), null);
		assert.equal(trials, 0);
		// The file that starts Pi is the same in every version.
		await Promise.all([go("2.0.0"), go("2.0.0")]);
		assert.equal(trials, 1, "two agents that start together share one trial");
		assert.equal(await go("2.0.0"), null);
		assert.equal(trials, 1);
		assert.ok(safe.length >= 1);
		assert.equal(loadFingerprintRegistry(dir).harnesses.pi?.cliVersion, "2.0.0");
		// PODA itself asks something else now: the old result says nothing of it.
		saveCapabilityReport(reportOf({ contract: "older" }), dir);
		await go("2.0.0");
		assert.equal(trials, 2);
	} finally {
		cleanup();
	}
});

test("an unsafe version is stopped every time without being tried again; one without a local check is only noted", async () => {
	const { dir, cleanup } = folder();
	try {
		let trials = 0;
		const unsafe: string[] = [];
		const go = (harness: string, version: string) =>
			checkChangedCli({ harness, fingerprint: { cliBinarySha256: `sha-${version}`, cliVersion: version }, iduHome: dir, check: async () => { trials += 1; return reportOf({ harness, version, sha: `sha-${version}`, contract: contractHash(harness), checks: [{ id: "isolation", state: "failed", detail: "the user's own instructions or skills reached the model" }] }); }, onUnsafe: (event) => unsafe.push(`${event.harness}@${event.cliVersion}: ${event.reason}`) });
		await go("pi", "1.0.0");
		await go("pi", "2.0.0");
		await go("pi", "2.0.0");
		assert.equal(trials, 1);
		assert.equal(unsafe.length, 2);
		assert.match(unsafe[0]!, /^pi@2\.0\.0: .*reached the model/);
		assert.equal(loadFingerprintRegistry(dir).harnesses.pi?.cliVersion, "1.0.0", "it is not remembered as good");
		await go("kimi", "1.0.0");
		await go("kimi", "2.0.0");
		assert.equal(trials, 1);
		assert.equal(loadFingerprintRegistry(dir).harnesses.kimi?.cliVersion, "2.0.0");
	} finally {
		cleanup();
	}
});

test("the installed OpenCode keeps a read-only worker read-only and reading in a hostile project", async (t) => {
	const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["opencode"], { encoding: "utf8", windowsHide: true });
	if (probe.status !== 0) {
		t.skip("opencode CLI not installed on this runner");
		return;
	}
	const report = await checkCliCapabilities("opencode");
	const byId = new Map(report.checks.map((check) => [check.id, check]));
	assert.equal(byId.get("read")?.state, "ok", JSON.stringify(report.checks));
	assert.equal(byId.get("readonly")?.state, "ok", JSON.stringify(report.checks));
	assert.equal(byId.get("isolation")?.state, "ok", JSON.stringify(report.checks));
	assert.equal(byId.get("mcp")?.state, "ok", JSON.stringify(report.checks));
	assert.deepEqual(blockingChecks(report), []);
});

test("the installed Codex reads and still cannot write in read-only mode", async (t) => {
	const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["codex"], { encoding: "utf8", windowsHide: true });
	if (probe.status !== 0) {
		t.skip("codex CLI not installed on this runner");
		return;
	}
	const report = await checkCliCapabilities("codex");
	const byId = new Map(report.checks.map((check) => [check.id, check]));
	assert.equal(byId.get("read")?.state, "ok", JSON.stringify(report.checks));
	assert.equal(byId.get("readonly")?.state, "ok", JSON.stringify(report.checks));
	assert.equal(byId.get("tools")?.state, "ok", JSON.stringify(report.checks));
	assert.deepEqual(blockingChecks(report), []);
});

test("the saved report says whether the installed CLI works; missing or other versions are not checked", () => {
	const { dir, cleanup } = folder();
	try {
		assert.deepEqual(installedCapabilityFrom({}, "qwen", "0.14.5"), { state: "not-checked", reason: "not checked" });
		saveCapabilityReport(
			{
				harness: "qwen",
				version: "0.14.5",
				sha: "s",
				contract: "c",
				at: "",
				tookMs: 1,
				checks: [{ id: "start", state: "failed", detail: "it did not finish a task with PODA's flags (code 0)" }],
			},
			dir,
		);
		assert.deepEqual(installedCapabilityFor("qwen", "0.14.5", dir), { state: "not-operational", reason: "it did not finish a task with PODA's flags (code 0)" });
		assert.equal(installedCapabilityFor("qwen", "0.15.0", dir).state, "not-checked", "a report of another version says nothing of this one");
		saveCapabilityReport(
			{ harness: "opencode", version: "opencode v2.6.6", sha: "s", contract: "c", at: "", tookMs: 1, checks: [{ id: "start", state: "ok", detail: "" }] },
			dir,
		);
		assert.equal(installedCapabilityFor("opencode", "2.6.6", dir).state, "works", "the version in a banner still matches the package version");
		saveCapabilityReport(
			{ harness: "pi", version: "1.11.0", sha: "s", contract: "c", at: "", tookMs: 1, checks: [{ id: "start", state: "unknown", detail: "" }] },
			dir,
		);
		assert.equal(installedCapabilityFor("pi", "1.11.0", dir).state, "not-checked");
	} finally {
		cleanup();
	}
});

test("figures that this version gives wrong are left unknown, and only those", () => {
	const { dir, cleanup } = folder();
	try {
		const usage: UsageReport = { harness: "pi", tokens: { inputTokens: 10, outputTokens: 5, reasoningTokens: null, cacheReadTokens: 1, cacheWriteTokens: null, totalTokens: 16 }, reportedCostUsd: 0.5, captured: true, incomplete: true };
		const print = { cliBinarySha256: "same-launcher", cliVersion: "2.0.0" };
		assert.equal(trustedUsage(usage, "pi", print, dir), usage, "nothing known: nothing changed");
		saveCapabilityReport(reportOf({ checks: [{ id: "cost", state: "failed", detail: "" }] }), dir);
		assert.deepEqual([trustedUsage(usage, "pi", print, dir).reportedCostUsd, trustedUsage(usage, "pi", print, dir).tokens.inputTokens], [null, 10]);
		assert.equal(trustedUsage(usage, "pi", { ...print, cliVersion: "2.0.1" }, dir), usage, "another version is not judged by this one");
		saveCapabilityReport(reportOf({ checks: [{ id: "tokens", state: "failed", detail: "" }] }), dir);
		assert.equal(trustedUsage(usage, "pi", print, dir).captured, false);
		assert.equal(Object.keys(loadCapabilityReports(dir)).length, 1);
		assert.ok(capabilityReportFor("pi", print, dir));
	} finally {
		cleanup();
	}
});
