#!/usr/bin/env node
/**
 * Builds poda-sandbox, the helper that isolates a program with Windows itself (AppContainer and Job Object), and
 * poda-sh, the shell an agent gets inside it, into dist/bin. Both are built from source here, never downloaded: an
 * unsigned program downloaded from the internet is what Windows Defender flags. They are built only on Windows and only
 * where Go is installed: without them PODA keeps using Docker, so a machine without Go still builds.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
// poda-sh is a module of its own: the helper, which changes folder permissions, keeps golang.org/x/sys as its only
// dependency.
const programs = ["poda-sandbox", "poda-sh"];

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
for (const name of programs) {
	const target = join(repo, "dist", "bin", `${name}.exe`);
	mkdirSync(dirname(target), { recursive: true });
	execFileSync("go", ["build", "-trimpath", "-ldflags", "-s -w", "-o", target, "."], {
		cwd: join(repo, "tools", name),
		stdio: "inherit",
		windowsHide: true,
		env: { ...process.env, CGO_ENABLED: "0", GOFLAGS: "-mod=readonly" },
	});
	console.log(`${name}: built ${target}`);
}
