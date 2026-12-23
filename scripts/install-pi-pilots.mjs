#!/usr/bin/env node
/**
 * Installs the pilots' own Pi 1.10.0 under `<IDU_HOME>/pi-pilots/1.10.0` from the
 * pinned files in `config/pi-pilots/1.10.0`. It only copies those two files and runs
 * `npm ci --ignore-scripts --no-audit --no-fund`; no settings, sessions or credentials
 * are copied and the global Pi is not touched.
 *
 * Usage: node scripts/install-pi-pilots.mjs [--idu-home <dir>]
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "1.10.0";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = join(repoRoot, "config", "pi-pilots", VERSION);
const args = process.argv.slice(2);
const iduFlag = args.indexOf("--idu-home");
const iduHome =
	iduFlag >= 0 && args[iduFlag + 1]
		? resolve(args[iduFlag + 1])
		: process.env.IDU_HOME || join(process.env.USERPROFILE || homedir(), ".idu");
const installDir = join(iduHome, "pi-pilots", VERSION);

for (const name of ["package.json", "package-lock.json"]) {
	const from = join(sourceDir, name);
	if (!existsSync(from)) {
		console.error(`Missing ${from}`);
		process.exit(1);
	}
}
mkdirSync(installDir, { recursive: true });
for (const name of ["package.json", "package-lock.json"]) {
	copyFileSync(join(sourceDir, name), join(installDir, name));
}

const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const result = existsSync(npmCli)
	? spawnSync(process.execPath, [npmCli, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
			cwd: installDir,
			stdio: "inherit",
			env: process.env,
		})
	: spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
			cwd: installDir,
			stdio: "inherit",
			env: process.env,
			shell: process.platform === "win32",
		});
if (result.error) {
	console.error(`Could not run npm: ${result.error.message}`);
	process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);

const packageJson = join(installDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
if (!existsSync(packageJson)) {
	console.error(`Installed package not found at ${packageJson}`);
	process.exit(1);
}
const installed = JSON.parse(readFileSync(packageJson, "utf8"));
if (installed.version !== VERSION) {
	console.error(`Expected Pi ${VERSION}, found ${installed.version ?? "missing"} at ${packageJson}`);
	process.exit(1);
}
console.log(`Pi ${VERSION} for the pilots installed at ${installDir}`);
