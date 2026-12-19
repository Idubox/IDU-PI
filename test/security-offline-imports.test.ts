import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Standing compile/test import guard inspired by mcpproxy-go's
 * `internal/security/detect/imports_test.go` (MIT).
 * Guarantees `src/security-detect-offline.ts` performs ZERO network, filesystem,
 * or process I/O.
 */
test("3A.2 import-guard: src/security-detect-offline.ts has zero network, fs, or process I/O", () => {
	const srcPath = resolve("src/security-detect-offline.ts");
	const content = readFileSync(srcPath, "utf8");

	const forbiddenModules = [
		"node:http",
		"node:https",
		"node:net",
		"node:tls",
		"node:dgram",
		"node:dns",
		"node:child_process",
		"node:fs",
		"node:os",
		"node:worker_threads",
		"http",
		"https",
		"net",
		"child_process",
		"fs",
	];

	for (const mod of forbiddenModules) {
		const importRe = new RegExp(`(?:from|import|require)\\s*\\(?\\s*["']${mod}["']`, "m");
		assert.equal(
			importRe.test(content),
			false,
			`Forbidden I/O module "${mod}" imported in src/security-detect-offline.ts`,
		);
	}

	assert.equal(/\bfetch\s*\(/.test(content), false, "fetch() is forbidden in offline scanner");
	assert.equal(/\beval\s*\(/.test(content), false, "eval() is forbidden in offline scanner");
	assert.equal(/\bnew\s+Function\b/.test(content), false, "new Function() is forbidden in offline scanner");
});
