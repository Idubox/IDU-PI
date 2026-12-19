import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildPodaSanitizedWorkspace } from "../src/poda/p07-5-sanitized-workspace.js";
import { PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN } from "../src/poda/poda-mission-contract.js";

function createSource(): string {
	const root = mkdtempSync(join(tmpdir(), "poda-sanitized-"));
	for (const file of PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN.sourceAllowlist) {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `// sanitized fixture: ${file}\nexport const ok = true;\n`, "utf8");
	}
	return root;
}

test("P07.5 sanitized workspace copies only the allowlist and assigns D0 after a clean scan", () => {
	const source = createSource();
	const output = join(mkdtempSync(join(tmpdir(), "poda-sanitized-out-")), "workspace");
	const result = buildPodaSanitizedWorkspace({ sourceRepoRoot: source, outputDir: output });
	assert.equal(result.valid, true, result.reasons.join("; "));
	assert.equal(result.derivedDataClass, "D0");
	assert.deepEqual([...result.copiedFiles].sort(), [...PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN.sourceAllowlist].sort());
	const report = JSON.parse(readFileSync(join(output, "..", "sanitized-workspace-report.json"), "utf8")) as {
		valid: boolean;
	};
	assert.equal(report.valid, true);
});

test("P07.5 sanitized workspace rejects secrets and PII before assigning D0", () => {
	const source = createSource();
	const target = join(source, "src/poda/cli-cockpit.ts");
	writeFileSync(target, "const apiKey = \"sk-1234567890abcdefghij\";\nconst email = \"person@example.com\";\n", "utf8");
	const output = join(mkdtempSync(join(tmpdir(), "poda-sanitized-out-")), "workspace");
	const result = buildPodaSanitizedWorkspace({ sourceRepoRoot: source, outputDir: output });
	assert.equal(result.valid, false);
	assert.equal(result.derivedDataClass, "unassigned");
	assert.ok(result.scanFindings.some((finding) => finding.pattern === "openai_like_key"));
	assert.ok(result.scanFindings.some((finding) => finding.kind === "pii"));
	assert.ok(result.reasons.some((reason) => /secret\/PII scan/.test(reason)));
});
