import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolveWindowsShim, unwrapCmdExecutable } from "../src/cmdline.js";
import { spawnSync } from "node:child_process";

// These cases build their own PATH entry instead of trusting whichever npm
// shims happen to be installed on the machine running the suite.
function withPathEntry<T>(dir: string, run: () => T): T {
	const original = process.env.PATH ?? "";
	process.env.PATH = `${dir}${delimiter}${original}`;
	try {
		return run();
	} finally {
		process.env.PATH = original;
	}
}

// `where` can answer with an 8.3 short path (RUNNER~1) while mkdtemp returns the
// long one, so compare canonical paths instead of raw strings.
function assertSamePath(actual: string | null, expected: string): void {
	assert.ok(actual, "expected a shim to be resolved");
	assert.equal(realpathSync.native(actual), realpathSync.native(expected));
}

test("resolveWindowsShim finds the .cmd shim a bare CLI name resolves to", async () => {
	if (process.platform !== "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "idu-shim-cmd-"));
	try {
		const shim = join(dir, "fake-cli.cmd");
		writeFileSync(shim, "@ECHO off\r\n", "utf8");
		withPathEntry(dir, () => {
			assertSamePath(resolveWindowsShim("fake-cli"), shim);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveWindowsShim falls back to a .bat shim", async () => {
	if (process.platform !== "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "idu-shim-bat-"));
	try {
		const shim = join(dir, "legacy-cli.bat");
		writeFileSync(shim, "@ECHO off\r\n", "utf8");
		withPathEntry(dir, () => {
			assertSamePath(resolveWindowsShim("legacy-cli"), shim);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveWindowsShim returns null when no shim exists", () => {
	if (process.platform !== "win32") return;
	assert.equal(resolveWindowsShim("idu-definitely-not-a-real-cli-xyz"), null);
});

test("resolveWindowsShim never lets shell metacharacters run", async () => {
	if (process.platform !== "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "idu-shim-inject-"));
	const originalCwd = process.cwd();
	// The function appends ".cmd" to the whole string, so a shell redirect would
	// create exactly this file in the current directory.
	const marker = join(dir, "idu-marker.txt.cmd");
	try {
		process.chdir(dir);
		// No separator anywhere in the name, so the early "already a path" return
		// cannot mask the shell question.
		assert.equal(resolveWindowsShim("nope&echo injected>idu-marker.txt"), null);
		assert.equal(existsSync(marker), false, "the name was interpreted by a shell");
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveWindowsShim ignores names that are already paths", () => {
	// Cross-platform: a separator means "not a bare name", so this returns
	// before touching PATH or spawning anything.
	assert.equal(resolveWindowsShim("tools/cli"), null);
	assert.equal(resolveWindowsShim("C:\\tools\\cli"), null);
});

test("Windows npm shim forwarding preserves quotes, spaces, %, &, |, <, > and option-like prompts verbatim", () => {
	if (process.platform !== "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "idu-argv-forward-"));
	try {
		const targetScript = join(dir, "echo-argv.mjs");
		writeFileSync(
			targetScript,
			"process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
			"utf8",
		);
		const shimCmd = join(dir, "echo-argv.cmd");
		writeFileSync(
			shimCmd,
			`@ECHO off\r\n"%~dp0..\\node.exe" "%~dp0echo-argv.mjs" %*\r\n`,
			"utf8",
		);

		const nastyPrompt = `--flag "quoted value" & %PATH% | <tag> 'single' (parens) 100% done`;
		const unwrapped = unwrapCmdExecutable(shimCmd, ["-p", nastyPrompt, "--end"]);
		assert.equal(unwrapped.isShell, false);
		assert.equal(unwrapped.command, process.execPath);

		const res = spawnSync(unwrapped.command, unwrapped.args, {
			encoding: "utf8",
			windowsHide: true,
		});
		assert.equal(res.status, 0, res.stderr);
		const parsed = JSON.parse(res.stdout) as string[];
		assert.deepEqual(parsed, ["-p", nastyPrompt, "--end"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Windows npm-style variable shim resolves its literal SET script and forwards shell metacharacters verbatim", () => {
	if (process.platform !== "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "idu-shim-vars-"));
	try {
		const scriptDir = join(dir, "node_modules", "fake");
		mkdirSync(scriptDir, { recursive: true });
		const targetScript = join(scriptDir, "entry.js");
		writeFileSync(targetScript, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n", "utf8");
		const shimCmd = join(dir, "fake-vars.cmd");
		writeFileSync(
			shimCmd,
			`@ECHO off\r\nSET "NODE_EXE=%~dp0\\node.exe"\r\nSET "ENTRY_JS=%~dp0\\node_modules\\fake\\entry.js"\r\n"%NODE_EXE%" "%ENTRY_JS%" %*\r\n`,
			"utf8",
		);
		const args = ["--flag \"quoted value\"", "a & b | c ^ d %PATH%", "spaces and 100% done", "--end"];
		const unwrapped = unwrapCmdExecutable(shimCmd, args);
		assert.equal(unwrapped.isShell, false);
		assert.equal(unwrapped.command, process.execPath);
		assert.deepEqual(unwrapped.args, [targetScript, ...args]);
		const res = spawnSync(unwrapped.command, unwrapped.args, { encoding: "utf8", windowsHide: true });
		assert.equal(res.status, 0, res.stderr);
		assert.deepEqual(JSON.parse(res.stdout), args);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Windows variable shim without a matching literal SET target is still refused", () => {
	if (process.platform !== "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "idu-shim-vars-missing-"));
	try {
		const shimCmd = join(dir, "unknown-vars.cmd");
		writeFileSync(
			shimCmd,
			`@ECHO off\r\nSET "ENTRY_JS=%~dp0\\node_modules\\missing\\entry.js"\r\n"%NODE_EXE%" "%ENTRY_JS%" %*\r\n`,
			"utf8",
		);
		assert.throws(() => unwrapCmdExecutable(shimCmd, ["task & whoami"]), /could not be resolved/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
