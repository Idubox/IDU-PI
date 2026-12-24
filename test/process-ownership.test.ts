import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askStartTime } from "../src/process-start.js";
import { isProcessAlive } from "../src/process-utils.js";
import {
	killChildTreeAsync,
	probeRunDescendants,
	runProcessKind,
	sharedServiceName,
	type ProcessRows,
} from "../src/poda/terminal/process-kill.js";

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

test("shared services and server processes are told apart from work by their own command line", () => {
	assert.equal(sharedServiceName('"C:\\x\\opencode.exe" serve --service --port 28894'), "opencode-service");
	assert.equal(sharedServiceName('node fake.js opencode serve --service'), "opencode-service");
	assert.equal(sharedServiceName('"C:\\Program Files\\nodejs\\node.exe" "C:\\x\\fake.js" opencode serve --service'), "opencode-service");
	assert.equal(sharedServiceName('"C:\\x\\opencode.exe" serve --stdio --port 0'), null);
	assert.equal(sharedServiceName("opencode run --format json --standalone"), null);
	assert.equal(sharedServiceName('opencode.exe run "harden opencode serve --service in docs"'), null, "a prompt that mentions it is not the service");
	assert.equal(sharedServiceName("node app.js serve --port 3000"), null);
	assert.equal(sharedServiceName("C:\\bin\\opencode.exe serve --service"), "opencode-service", "a path without quotes");
	assert.equal(sharedServiceName("C:\\bin\\opencode.exe run fix how node opencode serve --service starts"), null);

	assert.equal(runProcessKind('"C:\\x\\opencode.exe" serve --service'), "shared");
	assert.equal(runProcessKind('node "C:\\x\\cli.mjs" --stdio'), "server");
	assert.equal(runProcessKind("C:\\x\\lua-language-server.exe -E main.lua"), "server");
	assert.equal(runProcessKind("node C:\\x\\mcp-server.js"), "server");
	assert.equal(runProcessKind("engram mcp --tools=agent"), "server");
	assert.equal(runProcessKind('"C:\\x\\codegraph.exe" serve --path C:\\p --mcp'), "server");
	assert.equal(runProcessKind("node build.js --mcp"), "work", "an option of a build does not make it a server");
	assert.equal(runProcessKind("node build.js"), "work");
	assert.equal(runProcessKind("\\??\\C:\\WINDOWS\\system32\\conhost.exe 0x4"), "server", "the console of a hidden program is not work");
	assert.equal(runProcessKind('"C:\\x\\opencode.exe" run --format json', true), "server", "what the launcher starts is the agent itself");
	assert.equal(runProcessKind('"C:\\x\\opencode.exe" run --format json'), "work", "started by a tool it is work");
	assert.equal(runProcessKind('"C:\\Program Files\\nodejs\\node.exe" "C:\\n\\bin\\opencode" run --format json', true), "server", "the launcher in between");
	assert.equal(runProcessKind("node build.js run", true), "work");
});

test("on Windows an idle hidden program shows no work of its own, and one with a child at work does", { skip: process.platform !== "win32" && "Windows only", timeout: 60_000 }, async (t) => {
	const idle = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
	const busy = spawn(process.execPath, ["-e", "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }); setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
	t.after(async () => {
		await killChildTreeAsync(idle);
		await killChildTreeAsync(busy);
	});
	await settle(1_000);
	const workOf = async (pid: number): Promise<number> => {
		const found = await probeRunDescendants(pid, await askStartTime(pid));
		assert.equal(found.ok, true);
		return found.ok ? found.descendants.filter((one) => one.kind === "work").length : -1;
	};
	assert.equal(await workOf(idle.pid!), 0);
	assert.equal(await workOf(busy.pid!), 1);
});

test("the probe follows only children of the tree that are not older and never crosses a shared service", async () => {
	const rows = (over: Partial<ProcessRows> = {}): ProcessRows => ({
		ok: true,
		rows: [
			{ pid: 100, ppid: 1, created: "20261224014629.927257", commandLine: "opencode run --standalone" },
			{ pid: 101, ppid: 100, created: "20261224014629.927500", commandLine: "node build.js" },
			{ pid: 102, ppid: 100, created: "20261224014629.927600", commandLine: "node x.js opencode serve --service" },
			{ pid: 103, ppid: 102, created: "20261224014629.927700", commandLine: "node child-of-service.js" },
			{ pid: 104, ppid: 999, created: "20261224014629.927800", commandLine: "node orphan.js" },
			{ pid: 105, ppid: 100, created: "20261223014629.927257", commandLine: "node older-same-clock.js" },
			{ pid: 106, ppid: 101, created: "20261224014629.927900", commandLine: "node lsp --stdio" },
			{ pid: 107, ppid: 106, created: "20261224014630.000000", commandLine: "node helper.js" },
		],
		...over,
	});
	const read = async () => rows();
	const found = await probeRunDescendants(100, Date.parse("2026-12-24T01:46:29.927Z"), read);
	assert.equal(found.ok, true);
	if (!found.ok) return;
	assert.deepEqual(
		found.descendants.map((p) => [p.pid, p.kind]),
		[[101, "work"], [102, "shared"], [106, "server"], [107, "work"]],
	);
	assert.equal(found.descendants.some((p) => p.pid === 103), false, "nothing under a shared service is followed");
	assert.equal(found.descendants.some((p) => p.pid === 104 || p.pid === 105), false, "orphans and older children are not followed");

	const reused = await probeRunDescendants(100, Date.parse("2026-12-24T02:00:00.000Z"), read);
	assert.deepEqual(reused, { ok: true, descendants: [] }, "a root whose creation time does not match is not the run");
	assert.deepEqual(await probeRunDescendants(100, null, async () => ({ ok: false })), { ok: false });
});

function sleeper(dir: string, name: string, body = ""): string {
	const file = join(dir, `${name}.cjs`);
	writeFileSync(file, `require("node:fs").writeFileSync(${JSON.stringify(join(dir, `${name}.pid`))}, String(process.pid));\n${body}\nsetInterval(() => {}, 1000);`);
	return file;
}

const waitPid = async (dir: string, name: string): Promise<number> => {
	for (let n = 0; n < 200; n++) {
		try {
			const pid = Number(readFileSync(join(dir, `${name}.pid`), "utf8"));
			if (pid > 0) return pid;
		} catch {
			// not written yet
		}
		await settle(25);
	}
	throw new Error(`pid of ${name} was not written`);
};

test("on Windows a stop reaches what hangs from a console that Windows ends together with its Node parent", { skip: process.platform !== "win32" && "Windows only", timeout: 60_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "idu-ownership-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
	const last = sleeper(dir, "last");
	// As npm does: Node, then cmd, then Node. The cmd goes with the first one, and the last one would be left with nobody.
	const first = sleeper(dir, "first", `require("node:child_process").spawn("cmd.exe", ["/d", "/c", "node", ${JSON.stringify(last)}], { stdio: "ignore", windowsHide: true });`);
	const root = spawn(process.execPath, [first], { stdio: "ignore", windowsHide: true });
	const lastPid = await waitPid(dir, "last");
	t.after(() => {
		if (isProcessAlive(lastPid)) process.kill(lastPid);
	});
	assert.equal(await killChildTreeAsync(root), true);
	assert.equal(isProcessAlive(root.pid!), false);
	assert.equal(isProcessAlive(lastPid), false, "nothing of the tree is left alive");
});

test("on Windows a stop ends the proven tree but never a shared service or what hangs from it", { skip: process.platform !== "win32" && "Windows only", timeout: 60_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "idu-ownership-"));
	const pids: number[] = [];
	t.after(() => {
		try {
			const pattern = `'*${dir.replace(/'/g, "''")}*'`;
			spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like ${pattern} } | ForEach-Object { try { [Diagnostics.Process]::GetProcessById([int]$_.ProcessId).Kill() } catch {} }`], { encoding: "utf8", windowsHide: true, timeout: 15000 });
		} catch {
			// best effort cleanup
		}
		for (const pid of pids) if (isProcessAlive(pid)) try { process.kill(pid); } catch { /* gone */ }
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});
	const serviceChild = sleeper(dir, "svc-child");
	const service = sleeper(dir, "svc", `require("node:child_process").spawn(process.execPath, [${JSON.stringify(serviceChild)}], { detached: true, stdio: "ignore", windowsHide: true }).unref();`);
	const normal = sleeper(dir, "normal");
	const rootScript = sleeper(
		dir,
		"root",
		`const { spawn } = require("node:child_process");
const spawnIt = (args, opts = {}) => { const c = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true, ...opts }); c.unref(); return c; };
spawnIt([${JSON.stringify(normal)}]);
spawnIt([${JSON.stringify(service)}, "opencode", "serve", "--service"]);`,
	);
	const root = spawn(process.execPath, [rootScript], { stdio: "ignore", windowsHide: true });
	pids.push(root.pid!);
	const began = await askStartTime(root.pid!);
	const normalPid = await waitPid(dir, "normal");
	const servicePid = await waitPid(dir, "svc");
	const serviceChildPid = await waitPid(dir, "svc-child");
	pids.push(normalPid, servicePid, serviceChildPid);
	await settle(150);
	assert.equal(await killChildTreeAsync(root, began), true);
	await settle(300);
	assert.equal(isProcessAlive(root.pid!), false, "the run root is ended");
	assert.equal(isProcessAlive(normalPid), false, "its ordinary child is ended");
	assert.equal(isProcessAlive(servicePid), true, "the shared service is left alone");
	assert.equal(isProcessAlive(serviceChildPid), true, "everything under the shared service is left alone");

	// A shared service is never ended even when it is the process itself.
	const direct = spawn(process.execPath, [service, "opencode", "serve", "--service"], { stdio: "ignore", windowsHide: true });
	pids.push(direct.pid!);
	const directBegan = await askStartTime(direct.pid!);
	await settle(100);
	assert.equal(await killChildTreeAsync(direct, directBegan), false);
	assert.equal(isProcessAlive(direct.pid!), true);
	direct.kill();
});


