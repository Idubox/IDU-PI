import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_CLI_CONTRACTS, helpMentions } from "../src/harness-contract.js";

const here = dirname(fileURLToPath(import.meta.url));
const CMDLINE = join(here, "..", "..", "src", "cmdline.ts");

/** Flags and subcommands pushed in each `case` block of buildCommandLine. */
function flagsByCase(source: string): Map<string, Set<string>> {
	const result = new Map<string, Set<string>>();
	let labels: string[] = [];
	let collecting = false;
	let skippingBridge = false;
	for (const line of source.split(/\r?\n/)) {
		const label = /^\t\tcase "([\w-]+)":/.exec(line);
		if (label) {
			if (!collecting) labels = [];
			labels.push(label[1]);
			collecting = true;
			skippingBridge = false;
			continue;
		}
		if (collecting && /^\t\t(default:|\})/.test(line)) {
			collecting = false;
			skippingBridge = false;
		}
		if (!collecting) continue;
		// Antigravity stock mode spawns our own agy-acp-bridge.js, not the vendor `agy` binary.
		if (line.includes("agy-acp-bridge.js")) skippingBridge = true;
		if (skippingBridge) {
			if (/^\t\t\tbreak;/.test(line)) skippingBridge = false;
			continue;
		}
		if (!/args\.push|args\.unshift/.test(line) && !/^\s*"/.test(line)) continue;
		for (const m of line.matchAll(/"(--?[A-Za-z][\w-]*|exec|run|fork|resume)"/g)) {
			for (const l of labels) {
				const set = result.get(l) ?? new Set<string>();
				set.add(m[1]);
				result.set(l, set);
			}
		}
	}
	return result;
}

test("every flag src/cmdline.ts passes to a harness is listed in its contract", () => {
	const byCase = flagsByCase(readFileSync(CMDLINE, "utf8"));
	assert.ok(byCase.size >= 8, `expected the harness cases to be found, got ${[...byCase.keys()].join(", ")}`);
	for (const contract of HARNESS_CLI_CONTRACTS) {
		const known = new Set([...contract.flags, ...contract.subcommands]);
		for (const label of contract.cases) {
			for (const flag of byCase.get(label) ?? []) {
				assert.ok(known.has(flag), `cmdline.ts passes ${flag} to '${label}' but HARNESS_CLI_CONTRACTS does not list it`);
			}
		}
	}
});

test("helpMentions matches whole options only", () => {
	const help = "Options:\n  -p, --print            print\n  --session-id <id>   id\n  --model=<m>\nCommands:\n  exec   run";
	assert.ok(helpMentions(help, "-p"));
	assert.ok(helpMentions(help, "--session-id"));
	assert.ok(helpMentions(help, "--model"));
	assert.ok(helpMentions(help, "exec"));
	assert.ok(!helpMentions(help, "--session"), "--session must not match inside --session-id");
	assert.ok(!helpMentions(help, "--fork"));
});
