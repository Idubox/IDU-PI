#!/usr/bin/env node
/**
 * Builds poda-sandbox, the helper that isolates a program with Windows itself (AppContainer and Job Object), into
 * dist/bin. It is built only on Windows and only where Go is installed: without it PODA keeps using Docker, so a
 * machine without Go still builds.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(repo, "tools", "poda-sandbox");
const target = join(repo, "dist", "bin", "poda-sandbox.exe");

if (process.platform !== "win32") {
	console.log("poda-sandbox: not built (Windows only).");
	process.exit(0);
}
try {
	execFileSync("go", ["version"], { stdio: "ignore", windowsHide: true });
} catch {
	console.log("poda-sandbox: not built (Go is not installed); PODA keeps using Docker.");
	process.exit(0);
}
mkdirSync(dirname(target), { recursive: true });
execFileSync("go", ["build", "-trimpath", "-ldflags", "-s -w", "-o", target, "."], {
	cwd: source,
	stdio: "inherit",
	windowsHide: true,
	env: { ...process.env, CGO_ENABLED: "0", GOFLAGS: "-mod=readonly" },
});
console.log(`poda-sandbox: built ${target}`);
