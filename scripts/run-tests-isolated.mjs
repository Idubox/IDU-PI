#!/usr/bin/env node
/**
 * Runs the test suite against a throwaway IDU_HOME.
 *
 * Why this exists: idu-pi keeps its decision ledger, quota cache, session tree,
 * locks and logs under `~/.idu`. Several tests exercise code that writes there,
 * so a plain `node --test` wrote into the developer's real ledger on every run.
 * That is not hypothetical: seven `test-proj` entries had accumulated in a real
 * `decision_ledger.json`, one per run, and each carried the next id so the
 * numbering never showed the gap.
 *
 * This is the same pattern `Sistema_de_mantencion-RCM` uses for the mirror-image
 * problem, where the tests were writing to a production database and had to be
 * switched off entirely with an opt-in flag. Here the state is cheap and
 * disposable, so isolation is on by default instead.
 *
 * It is a wrapper rather than a shell line because setting an environment
 * variable per-command is not portable to Windows, which is where this runs.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, readdirSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const testDir = join(repoRoot, "dist", "test");

if (!existsSync(testDir)) {
	console.error(`No compiled tests at ${testDir}. Run the TypeScript build first.`);
	process.exit(1);
}

// Listed explicitly rather than globbed: a shell glob is not portable to
// Windows, and handing node the file list keeps the command identical on both.
const all = readdirSync(testDir)
	.filter((name) => name.endsWith(".test.js"))
	.sort();
// Test files may follow the command, as in `test/quota.test.ts`: only those run. The rest are options for `node --test`.
const isTestFile = (arg) => /\.test\.[jt]s$/.test(arg);
const wanted = process.argv.slice(2).filter(isTestFile).map((arg) => basename(arg).replace(/\.ts$/, ".js"));
const missing = wanted.filter((name) => !all.includes(name));
if (missing.length > 0) {
	console.error(`No such test: ${missing.join(", ")}.`);
	process.exit(1);
}
const files = (wanted.length > 0 ? wanted : all).map((name) => join(testDir, name));

if (files.length === 0) {
	console.error(`No *.test.js files in ${testDir}.`);
	process.exit(1);
}

// One folder for all that the run writes: its IDU_HOME and the temporary folders of the tests. Many tests leave theirs
// behind (some 400 per run, tens of thousands after some weeks), and removing this one removes them all.
const runFolder = mkdtempSync(join(tmpdir(), "idu-test-run-"));
const isolatedHome = join(runFolder, "home");
const isolatedTemp = join(runFolder, "tmp");
mkdirSync(isolatedHome);
mkdirSync(isolatedTemp);
// The tests live under a temporary IDU_HOME, but the pilots' own Pi 1.10.0 stays in the
// real one: pass that place explicitly and read only from it.
const realIduHome = process.env.IDU_HOME || join(process.env.USERPROFILE || homedir(), ".idu");
const pilotsPiPackage = join(
	realIduHome,
	"pi-pilots",
	"1.10.0",
	"node_modules",
	"@earendil-works",
	"pi-coding-agent",
);

// A fleet worker runs this suite with IDU_WORKER=true. Passing it through made
// the tests that exercise the orchestrator-side MCP tools fail under the worker
// guard, which pushed workers to clear IDU_WORKER themselves, and they must
// never change it. Only the test child loses it; the worker's shell keeps it.
// The same goes for IDU_FLEET: the throwaway home has no fleet of that name.
// Windows env names are case-insensitive, so match the key that way.
const testEnv = { ...process.env };
for (const key of Object.keys(testEnv)) {
	if (["IDU_WORKER", "IDU_FLEET", "IDU_HOME", "TEMP", "TMP", "TMPDIR"].includes(key.toUpperCase())) delete testEnv[key];
}
Object.assign(testEnv, { IDU_HOME: isolatedHome, IDU_PI_PILOTS_PACKAGE_DIR: pilotsPiPackage, TEMP: isolatedTemp, TMP: isolatedTemp, TMPDIR: isolatedTemp });

// Options for `node --test` may follow the command, as in `--test-concurrency=6`.
const res = spawnSync(process.execPath, ["--test", ...process.argv.slice(2).filter((arg) => !isTestFile(arg)), ...files], {
	stdio: "inherit",
	env: testEnv,
});
// A PowerShell that a test left starting makes its profile folders again up to a second after everything else ended.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
// Before leaving: `process.exit` inside a `try` never gets to its `finally`, and each run left its folder, with a copy of Node.
try {
	rmSync(runFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch {
	// A temp directory left behind is a nuisance, not a failure.
}
process.exit(res.status === null ? 1 : res.status);
