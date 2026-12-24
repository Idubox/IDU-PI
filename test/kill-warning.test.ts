import test from "node:test";
import assert from "node:assert/strict";
import { processKillWarnings } from "../src/poda/terminal/kill-warning.js";

const commandEvent = (command: string) =>
	JSON.stringify({ type: "tool_use", part: { tool: "shell", state: { input: { command } } } });
const textEvent = (text: string) => JSON.stringify({ type: "text", part: { text } });
const outputEvent = (output: string) => JSON.stringify({ type: "tool_use", part: { tool: "shell", state: { input: {}, output } } });
const logOf = (...commands: string[]) => commands.map(commandEvent).join("\n");

test("commands that end processes by name or by an unproven pid are warned in one Spanish line", () => {
	const warnings = processKillWarnings(
		logOf(
			"taskkill //PID 49328 //T //F",
			"taskkill /IM opencode.exe /F",
			"Stop-Process -Name node",
			"Stop-Process -Id 4242",
			"pkill -f server.js",
			"killall node",
			"wmic process where name='x.exe' delete",
			"bash -lc \"taskkill /IM foo /F\"",
			"kill 777",
		),
	);
	assert.equal(warnings.length, 9);
	for (const warning of warnings) assert.match(warning, /^Aviso: cerró procesos que no consta que arrancara: /);
	assert.ok(warnings[0]!.includes("taskkill //PID 49328 //T //F"));
	assert.ok(warnings[8]!.includes("kill 777"));
});

test("a pid that the same log shows as started is not warned, and ordinary commands or scripts are left alone", () => {
	const log = [
		commandEvent("node server.js"),
		outputEvent("started server pid 4242"),
		commandEvent("kill 4242"),
		commandEvent("taskkill /PID 4242 /F"),
		outputEvent("[1] 5555"),
		commandEvent("wmic process where processid=5555 delete"),
		commandEvent("kill $!"),
		commandEvent("node cleanup-child.js"),
		commandEvent("echo hi"),
	].join("\n");
	assert.deepEqual(processKillWarnings(log), []);
});

test("a pid that was only seen in a listing is not one that the agent started", () => {
	const log = [
		commandEvent("powershell -Command \"Get-CimInstance Win32_Process | Select ProcessId,CommandLine\""),
		outputEvent("ProcessId : 49328\nCommandLine : opencode.exe serve --service\npid: 49328"),
		textEvent("our first test spawned shared service 49328, so it is ours"),
		commandEvent("taskkill //PID 49328 //T //F"),
	].join("\n");
	assert.equal(processKillWarnings(log).length, 1);
});

test("a malformed log never throws, repeated commands warn once, and long commands are cut", () => {
	assert.deepEqual(processKillWarnings("{ broken\nnot json\n"), []);
	const twice = processKillWarnings(logOf("pkill node", "pkill node"));
	assert.equal(twice.length, 1);
	const long = "taskkill /IM " + "x".repeat(300) + " /F";
	const warning = processKillWarnings(logOf(long))[0]!;
	assert.ok(warning.length < 220);
	assert.ok(warning.endsWith("…"));
});
