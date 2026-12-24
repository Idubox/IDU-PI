import test from "node:test";
import assert from "node:assert/strict";
import { handleMcpMethod, LEGACY_TOOL_ALIASES, TOOLS } from "../src/mcp-server.js";
import {
	setWorkerNotificationSink,
	stopAllRunWatchers,
	watchRunCompletion,
	type McpWorkerNotificationParams,
} from "../src/mcp-handlers.js";
import { IDU_LOGS_DIR, IDU_SESSIONS_DIR } from "../src/config.js";
import {
	CrossCliProcessManager,
	sanitizeRunRecordForDisk,
	writeSessionRecordAtomic,
} from "../src/process-manager.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { QUOTA_CACHE_PATH } from "../src/json-file.js";
import { writeCache } from "../src/quota.js";
import type { QuotaSnapshot } from "../src/types.js";

/**
 * A cache entry seeded by the MCP test below. The figures are the real ones
 * codex reported on 2026-10-01, so the assertion reads like a real reading
 * rather than a placeholder that would pass against any implementation.
 */
const CACHE_SEEDED_SNAPSHOT: QuotaSnapshot = {
	source: "codex",
	harness: "codex",
	billingModel: "plan",
	plan: "plus",
	meters: {
		"rate-limit": {
			id: "rate-limit",
			label: "Rate limit",
			windows: {
				"5h": { remainingPercent: 97, resetsAt: null, resetsInSeconds: null, windowSeconds: 18000 },
			},
		},
	},
	capturedAt: "2026-10-01T20:00:00.000Z",
	stale: false,
	unknownReason: null,
};

test("MCP tools/list is empty inside a delegated worker", async () => {
	process.env.IDU_WORKER = "true";
	try {
		const listed = (await handleMcpMethod("tools/list", undefined)) as {
			tools: Array<{ name: string }>;
		};
		assert.deepEqual(
			listed.tools,
			[],
			"a worker must not see any idu-pi tool, least of all idu_delegate",
		);
	} finally {
		delete process.env.IDU_WORKER;
	}
});

test("MCP tools/call is refused inside a worker even if a tool is named by hand", async () => {
	process.env.IDU_WORKER = "true";
	try {
		// tools/list is advisory. A client that cached the orchestrator's
		// catalogue can still name a tool, so the call itself must be refused.
		const result = (await handleMcpMethod("tools/call", {
			name: "idu_capabilities",
			arguments: {},
		})) as { isError: boolean; content: Array<{ text: string }> };

		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /not available inside a delegated worker/);
	} finally {
		delete process.env.IDU_WORKER;
	}
});

test("MCP idu_delegate cannot be called from a worker through the MCP path", async () => {
	process.env.IDU_WORKER = "true";
	try {
		const result = (await handleMcpMethod("tools/call", {
			name: "idu_delegate",
			arguments: { task: "should never run", profile: "explore-1" },
		})) as { isError: boolean };

		assert.equal(result.isError, true, "the MCP path must refuse delegation from a worker");
	} finally {
		delete process.env.IDU_WORKER;
	}
});

test("MCP tools/list is complete for the orchestrator", async () => {
	delete process.env.IDU_WORKER;
	const listed = (await handleMcpMethod("tools/list", undefined)) as {
		tools: Array<{ name: string }>;
	};
	assert.equal(listed.tools.length, TOOLS.length);
	assert.ok(listed.tools.some((t) => t.name === "idu_delegate"));
});

test("MCP server exposes exactly 7 permission-bounded canonical tools and routes all legacy aliases silently", async () => {
	assert.equal(TOOLS.length, 7);
	const names = TOOLS.map((t) => t.name);
	assert.deepEqual(names, [
		"idu_project",
		"idu_worker",
		"idu_delegate",
		"idu_decide",
		"idu_machine_inspect",
		"idu_machine_lease",
		"idu_machine_reap",
	]);

	// Legacy aliases are hidden from tools/list (0 tokens) and point to valid canonical tools.
	assert.equal(Object.keys(LEGACY_TOOL_ALIASES).length, 16);
	for (const [legacy, spec] of Object.entries(LEGACY_TOOL_ALIASES)) {
		assert.ok(!names.includes(legacy), `legacy alias ${legacy} must not appear in canonical TOOLS`);
		assert.ok(names.includes(spec.tool), `legacy alias ${legacy} -> ${spec.tool} must exist in TOOLS`);
	}

	// Verify canonical schema size stays compact (< 9000 chars ~ < 2400 tokens).
	const schemaChars = JSON.stringify(TOOLS).length;
	assert.ok(schemaChars < 9000, `Expected compact 7-tool schema < 9000 chars, got ${schemaChars}`);

	// Verify canonical idu_project(status) works directly.
	const projRes = (await handleMcpMethod("tools/call", {
		name: "idu_project",
		arguments: { action: "status" },
	})) as { content: Array<{ text: string }> };
	const parsed = JSON.parse(projRes.content[0].text);
	assert.equal(parsed.ok, true);
});

test("MCP initialize returns valid 2024-11-05 protocol", async () => {
	const res = (await handleMcpMethod("initialize", {})) as {
		protocolVersion: string;
		serverInfo: { name: string; version: string };
	};
	assert.equal(res.protocolVersion, "2024-11-05");
	assert.equal(res.serverInfo.name, "idu-cross-cli");
	// Read from package.json so a version bump never needs a test edit.
	const { readFileSync } = await import("node:fs");
	const { resolve } = await import("node:path");
	const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string };
	assert.equal(res.serverInfo.version, pkg.version);
});

test("MCP idu_status returns git and workspace health", async () => {
	const res = (await handleMcpMethod("tools/call", { name: "idu_status", arguments: {} })) as {
		content: Array<{ text: string }>;
	};
	assert.ok(res.content[0].text);
	const parsed = JSON.parse(res.content[0].text);
	assert.equal(parsed.ok, true);
	assert.ok(parsed.cwd);
	assert.ok(parsed.branch);
});

test("MCP idu_preflight evaluates change risk cleanly", async () => {
	const res = (await handleMcpMethod("tools/call", {
		name: "idu_preflight",
		arguments: { request: "Refactor core loop", change_mode: "refactor" },
	})) as { content: Array<{ text: string }> };
	const parsed = JSON.parse(res.content[0].text);
	assert.ok(parsed.risk);
	assert.ok(parsed.advisory);
	assert.equal(parsed.request, "Refactor core loop");
});

test("MCP idu_decision_record and idu_decision_list work dually", async () => {
	const recordRes = (await handleMcpMethod("tools/call", {
		name: "idu_decision_record",
		arguments: {
			project_id: "test-proj",
			decision: "Use lean MCP server",
			decided_by: "agent-test",
			target_kind: "architecture",
			target_id: "mcp-server",
			rationale: "Token optimization and simplicity",
		},
	})) as { content: Array<{ text: string }> };
	const recordParsed = JSON.parse(recordRes.content[0].text);
	assert.equal(recordParsed.ok, true);

	const listRes = (await handleMcpMethod("tools/call", {
		name: "idu_decision_list",
		arguments: { project_id: "test-proj", limit: 5 },
	})) as { content: Array<{ text: string }> };
	const listParsed = JSON.parse(listRes.content[0].text);
	assert.ok(Array.isArray(listParsed));
	assert.ok(listParsed.some((d: { decision: string }) => d.decision === "Use lean MCP server"));
});

test("MCP idu_session_list returns session array", async () => {
	const res = (await handleMcpMethod("tools/call", {
		name: "idu_session_list",
		arguments: {},
	})) as { content: Array<{ text: string }> };
	const list = JSON.parse(res.content[0].text);
	assert.ok(Array.isArray(list));
});

test("MCP schema validation rejects missing required arguments and invalid enums", async () => {
	// Missing required "request"
	const resMissing = (await handleMcpMethod("tools/call", {
		name: "idu_preflight",
		arguments: {},
	})) as { isError?: boolean; content: Array<{ text: string }> };
	assert.equal(resMissing.isError, true);
	assert.ok(resMissing.content[0].text.includes("Missing required parameter: 'request'"));

	// Invalid enum value
	const resEnum = (await handleMcpMethod("tools/call", {
		name: "idu_preflight",
		arguments: { request: "Valid task", change_mode: "invalid_mode" },
	})) as { isError?: boolean; content: Array<{ text: string }> };
	assert.equal(resEnum.isError, true);
	assert.ok(resEnum.content[0].text.includes("must be one of"));

	// Invalid argument type
	const resType = (await handleMcpMethod("tools/call", {
		name: "idu_delegate",
		arguments: { task: 12345, profile: "explore-1" },
	})) as { isError?: boolean; content: Array<{ text: string }> };
	assert.equal(resType.isError, true);
	assert.ok(resType.content[0].text.includes("must be a string"));

	// Unknown parameter rejected (strict closed schema)
	const resUnknown = (await handleMcpMethod("tools/call", {
		name: "idu_status",
		arguments: { project_path: process.cwd(), bogus_param: "x" },
	})) as { isError?: boolean; content: Array<{ text: string }> };
	assert.equal(resUnknown.isError, true);
	assert.ok(resUnknown.content[0].text.includes("Unknown parameter 'bogus_param'"));

	// Postflight missing required expected_files
	const resPostMissing = (await handleMcpMethod("tools/call", {
		name: "idu_postflight",
		arguments: { task_id: "test-task" },
	})) as { isError?: boolean; content: Array<{ text: string }> };
	assert.equal(resPostMissing.isError, true);
	assert.ok(resPostMissing.content[0].text.includes("Missing required parameter: 'expected_files'"));
});

test("buildWorkerArgs enforces fail-closed permissions", async () => {
	const { buildWorkerArgs } = await import("../src/cmdline.js");
	const baseConfig = {
		version: "2.1.0",
		oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
		clis: {
			claude: { command: "claude", argsTemplate: [] },
			codex: { command: "codex", argsTemplate: [] },
		},
		defaultTimeoutMs: 300000,
		maxConcurrentWorkers: 4,
	};

	// 1. Missing or undefined permissions -> NO bypass
	const defaultProfile = { harness: "claude", model: "opus" };
	const res1 = buildWorkerArgs(defaultProfile, "Test task", [], baseConfig);
	assert.ok(!res1.args.includes("bypassPermissions"), "Undefined permissions must NOT bypass");

	// 2. Read-only permissions -> NO bypass
	const readOnlyProfile = { harness: "claude", model: "opus", permissions: "read-only" as const };
	const res2 = buildWorkerArgs(readOnlyProfile, "Test task", [], baseConfig);
	assert.ok(!res2.args.includes("bypassPermissions"), "Read-only permissions must NOT bypass");

	// 3. Typo in permissions -> NO bypass
	const typoProfile = { harness: "codex", permissions: "workspace-mode" as any };
	const res3 = buildWorkerArgs(typoProfile, "Test task", [], baseConfig);
	assert.ok(!res3.args.includes("--dangerously-bypass-approvals-and-sandbox"), "Typo must NOT bypass");

	// 4. Strict workspace permissions -> Bypasses allowed
	const wsProfile = { harness: "claude", permissions: "workspace" as const };
	const res4 = buildWorkerArgs(wsProfile, "Test task", [], baseConfig);
	assert.ok(res4.args.includes("bypassPermissions"), "Strict workspace must allow bypass");
});

test("Protocol Guard: SKILL.md documents exactly the 7 canonical tools with zero ghosts", async () => {
	const { readFileSync } = await import("node:fs");
	const { resolve } = await import("node:path");

	const skillPath = resolve(".pi/skills/idu-pi-parent-protocol/SKILL.md");
	const skillContent = readFileSync(skillPath, "utf8");

	// Every real tool must be present in the skill
	for (const tool of TOOLS) {
		assert.ok(
			skillContent.includes(`\`${tool.name}\``),
			`Canonical tool ${tool.name} must be documented in SKILL.md`,
		);
	}

	// Zero ghost tools: extract all `idu_*` mentions from the table
	const toolTableMatch = skillContent.match(/## Canonical Tool Catalog[\s\S]*?##/);
	assert.ok(toolTableMatch, "Canonical Tool Catalog section must exist");
	const tableText = toolTableMatch[0];
	const mentionedTools = Array.from(tableText.matchAll(/`idu_[a-z0-9_]+`/g)).map((m) => m[0].replace(/`/g, ""));
	const uniqueMentioned = Array.from(new Set(mentionedTools));

	assert.equal(uniqueMentioned.length, 7, `Expected exactly 7 unique tools in SKILL table, found: ${uniqueMentioned.length}`);

	// Verify byte identity across copies
	const agentsSkillPath = resolve(".agents/skills/idu-pi-parent-protocol/SKILL.md");
	const p1 = readFileSync(skillPath);
	const p2 = readFileSync(agentsSkillPath);
	assert.ok(p1.equals(p2), "Project-local SKILL.md copies must be byte-identical");
});

test("Protocol Guard: SKILL.md is compact, references exist in both mirrors, and non-orchestrators are told to stop", async () => {
	const { existsSync, readFileSync } = await import("node:fs");
	const { resolve } = await import("node:path");

	const canonical = readFileSync(resolve("skills-bundle/idu-pi-parent-protocol/SKILL.md"), "utf8");
	assert.ok(
		Buffer.byteLength(canonical, "utf8") < 10_000,
		"SKILL.md must stay under 10 KB so an orchestrator session does not carry every detail",
	);
	assert.match(canonical, /IDU_WORKER=true/u, "SKILL.md must stop delegated workers");
	assert.match(canonical, /PODA/u, "SKILL.md must stop PODA orchestrator sessions");
	assert.match(canonical, /Read this file when/u, "SKILL.md must point to on-demand references");

	const referenceFiles = [
		"compatibility.md",
		"references/delegation.md",
		"references/recovery.md",
		"references/providers.md",
		"references/memory.md",
		"references/diagnostics.md",
	];
	for (const file of referenceFiles) {
		const bundlePath = resolve("skills-bundle/idu-pi-parent-protocol", file);
		assert.ok(existsSync(bundlePath), `missing canonical reference ${file}`);
		const canonicalBytes = readFileSync(bundlePath);
		for (const mirror of [".agents/skills", ".pi/skills"]) {
			const mirrorPath = resolve(mirror, "idu-pi-parent-protocol", file);
			assert.ok(existsSync(mirrorPath), `missing mirror ${mirrorPath}`);
			assert.ok(
				readFileSync(mirrorPath).equals(canonicalBytes),
				`${mirrorPath} must be byte-identical to the canonical bundle`,
			);
		}
	}
});

test("matchesExpectedFile precision and runPostflight records audit decision", async () => {
	const { matchesExpectedFile, runPostflight } = await import("../src/quality.js");
	const { listDecisions } = await import("../src/decision-ledger.js");

	// 1. Precision matches (strict: bare basename does NOT wildcard into subdirs; explicit globs work)
	assert.equal(matchesExpectedFile("src/quality.ts", "src/quality.ts"), true);
	assert.equal(matchesExpectedFile("src/quality.ts", "quality.ts"), false);
	assert.equal(matchesExpectedFile("quality.ts", "quality.ts"), true);
	assert.equal(matchesExpectedFile("src/quality.ts", "src/*.ts"), true);
	assert.equal(matchesExpectedFile("src/quality.ts", "src/"), true);
	assert.equal(matchesExpectedFile("src/mcp-server.ts", "src/quality.ts"), false);
	assert.equal(matchesExpectedFile("src", "src/quality.ts"), false);

	// 2. Postflight records audit in decision ledger
	const taskId = "test-postflight-audit-" + Date.now();
	const res = runPostflight({ taskId, expectedFiles: ["package.json"] });
	assert.ok(res.summary);

	const decisions = listDecisions({ limit: 5 });
	assert.ok(decisions.some((d) => d.targetId === taskId), "Postflight must record into decision ledger");

	// 3. Postflight with empty expectedFiles flags any observed changes as blast-radius violation
	const resEmpty = runPostflight({ taskId: "test-empty-expected", expectedFiles: [] });
	if (resEmpty.observedChangedCount > 0) {
		assert.equal(resEmpty.matchesIntent, false, "Empty expectedFiles with observed changes must fail intent");
		assert.equal(resEmpty.unexpectedFiles.length, resEmpty.observedChangedCount);
	}
});

test("parsePorcelainLine accurately extracts paths preserving fixed XY prefix", async () => {
	const { parsePorcelainLine } = await import("../src/quality.js");

	// Unstaged modification with leading space (Claude Opus repro case)
	assert.equal(parsePorcelainLine(" M a.txt"), "a.txt");
	assert.equal(parsePorcelainLine(" M src/quality.ts"), "src/quality.ts");

	// Staged modification
	assert.equal(parsePorcelainLine("M  src/mcp-server.ts"), "src/mcp-server.ts");

	// Untracked file
	assert.equal(parsePorcelainLine("?? new-file.ts"), "new-file.ts");

	// Rename: XY old -> new
	assert.equal(parsePorcelainLine("R  old-name.ts -> new-name.ts"), "new-name.ts");

	// Quoted paths
	assert.equal(parsePorcelainLine(' M "path with spaces/file.txt"'), "path with spaces/file.txt");

	// Empty or invalid lines
	assert.equal(parsePorcelainLine(""), null);
	assert.equal(parsePorcelainLine("   "), null);
});

test("MCP idu_delegate and idu_worker descriptions mandate silent 540s wait and forbid --follow", () => {
	const delegateTool = TOOLS.find((t) => t.name === "idu_delegate");
	assert.ok(delegateTool, "idu_delegate must exist");
	const asyncProp = (delegateTool.inputSchema as any).properties.async;
	assert.ok(asyncProp.description.includes("--timeout 540000"), "idu_delegate async description must mention --timeout 540000");
	assert.ok(asyncProp.description.includes("do NOT use --follow"), "idu_delegate async description must forbid --follow");

	const workerTool = TOOLS.find((t) => t.name === "idu_worker");
	assert.ok(workerTool, "idu_worker must exist");
	assert.ok(workerTool.description.includes("--timeout 540000"), "idu_worker description must mention --timeout 540000");
	assert.ok(!workerTool.description.includes("--follow"), "idu_worker description must not suggest --follow");
});

test("Docs Guard: README profile table matches DEFAULT_PROFILES exactly (zero drift)", async () => {
	const { DEFAULT_PROFILES } = await import("../src/config.js");
	const { readFileSync } = await import("node:fs");
	const { resolve } = await import("node:path");

	const readme = readFileSync(resolve("README.md"), "utf8");
	const section = readme.match(/## Perfiles de Ejecución[\s\S]*?(?=\n## )/);
	assert.ok(section, "README must contain a '## Perfiles de Ejecución' section");

	const documented = Array.from(section![0].matchAll(/^\|\s*`([a-z0-9-]+)`\s*\|/gim)).map((m) => m[1]);
	const actual = Object.keys(DEFAULT_PROFILES.profiles);

	assert.ok(documented.length > 0, "README profile table must list at least one profile");
	assert.deepEqual(
		[...documented].sort(),
		[...actual].sort(),
		`README profile table is out of sync with DEFAULT_PROFILES.\n  documented: ${documented.join(", ")}\n  in code:     ${actual.join(", ")}\nAdd or remove the profile in both places.`,
	);
});

test("Regression: idu preflight --cwd is honored and never swallowed into the request text", async () => {
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { join, resolve } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const execFileAsync = promisify(execFile);

	const cliPath = resolve("dist/src/cli.js");
	const repoRoot = resolve(".");

	// A throwaway git repo with exactly one untracked file.
	const target = mkdtempSync(join(tmpdir(), "idu-preflight-cwd-"));
	try {
		await execFileAsync("git", ["init", "-q"], { cwd: target });
		writeFileSync(join(target, "only-dirty-file.txt"), "dirty\n", "utf8");

		// Run from the repo root (a clean tree) but target the dirty temp repo.
		// Before the fix, --cwd was absorbed into the request string and the
		// audit silently ran against the repo root, reporting success anyway.
		const { stdout } = await execFileAsync(
			process.execPath,
			[cliPath, "preflight", "Tarea de prueba", "--cwd", target],
			{ cwd: repoRoot },
		);
		const parsed = JSON.parse(stdout);

		assert.ok(
			!parsed.request.includes("--cwd"),
			`--cwd must not leak into the request text (got: ${parsed.request})`,
		);
		assert.equal(parsed.request, "Tarea de prueba");
		assert.equal(
			parsed.uncommittedCount,
			1,
			"preflight must inspect the --cwd target, not the invoking directory",
		);
		assert.deepEqual(parsed.uncommittedFiles, ["?? only-dirty-file.txt"]);
	} finally {
		try { rmSync(target, { recursive: true, force: true }); } catch {}
	}
});

test("Regression: destructive preflight on a clean tree does not claim a phantom uncommitted set", async () => {
	const { runPreflight } = await import("../src/quality.js");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const execFileAsync = promisify(execFile);

	// git init is required: a bare temp dir would be absorbed by whatever
	// repository encloses it (git searches parent directories), and the
	// assertion below would then measure that repo instead of a clean tree.
	const scratch = mkdtempSync(join(tmpdir(), "idu-preflight-destructive-"));
	try {
		await execFileAsync("git", ["init", "-q"], { cwd: scratch });
		const res = runPreflight({ request: "Borrar cosas", changeMode: "destructive", cwd: scratch });
		assert.equal(res.risk, "high");
		assert.equal(res.uncommittedCount, 0);
		assert.ok(
			res.advisory.includes("destructive change mode"),
			`advisory must name the real cause; got: ${res.advisory}`,
		);
		assert.ok(
			!res.advisory.includes("(0 files)"),
			"advisory must not report a 0-file uncommitted set as a cause of high risk",
		);
	} finally {
		try { rmSync(scratch, { recursive: true, force: true }); } catch {}
	}
});

test("MCP idu_capabilities adds quota only when the orchestrator asks for it", async () => {
	const read = async (args: Record<string, unknown>) => {
		const res = (await handleMcpMethod("tools/call", {
			name: "idu_capabilities",
			arguments: args,
		})) as { isError?: boolean; content: Array<{ text: string }> };
		return { isError: res.isError === true, body: JSON.parse(res.content[0].text) as Record<string, unknown> };
	};

	// No argument at all. Two of the four sources spend a model call to answer,
	// so this must stay a cheap local read: no quota field, no probe.
	const bare = await read({});
	assert.ok(
		!("quota" in bare.body),
		"quota must be opt-in: probing is a deliberate act, not a side effect of looking at the catalogue",
	);

	// include_quota: true. The cache is seeded first so this asserts the MCP
	// plumbing without spending a live call or waiting on one.
	const hadCache = existsSync(QUOTA_CACHE_PATH);
	const previous = hadCache ? readFileSync(QUOTA_CACHE_PATH, "utf8") : null;
	try {
		writeCache(QUOTA_CACHE_PATH, [CACHE_SEEDED_SNAPSHOT], Date.now());

		const asked = await read({ include_quota: true });
		assert.equal(asked.isError, false);
		const quota = asked.body.quota as QuotaSnapshot[] | undefined;
		assert.ok(Array.isArray(quota), "include_quota: true must add the quota field");
		assert.equal(quota.length, 1);
		assert.equal(quota[0].source, "codex");
		assert.equal(quota[0].stale, true, "a cache reading must admit that it came from cache");
		assert.equal(quota[0].meters["rate-limit"]?.windows["5h"]?.remainingPercent, 97);
	} finally {
		if (previous === null) rmSync(QUOTA_CACHE_PATH, { force: true });
		else writeFileSync(QUOTA_CACHE_PATH, previous, "utf8");
	}
});

test("MCP idu_capabilities only_quota returns the quota alone, and still returns it", async () => {
	const read = async (args: Record<string, unknown>) => {
		const res = (await handleMcpMethod("tools/call", {
			name: "idu_capabilities",
			arguments: args,
		})) as { isError?: boolean; content: Array<{ text: string }> };
		return { isError: res.isError === true, text: res.content[0].text, body: JSON.parse(res.content[0].text) as Record<string, unknown> };
	};

	const hadCache = existsSync(QUOTA_CACHE_PATH);
	const previous = hadCache ? readFileSync(QUOTA_CACHE_PATH, "utf8") : null;
	try {
		writeCache(QUOTA_CACHE_PATH, [CACHE_SEEDED_SNAPSHOT], Date.now());

		// Asked for the quota on its own, without also passing include_quota.
		// only_quota implies the read: an orchestrator that says "just the quota"
		// must not come back with a payload that has no quota in it.
		const only = await read({ only_quota: true });
		assert.equal(only.isError, false);
		assert.deepEqual(
			Object.keys(only.body),
			["quota"],
			"only_quota must drop the profile list and the CLI detection, not merely hide them",
		);
		assert.ok(Array.isArray(only.body.quota), "only_quota implies include_quota");
		assert.equal((only.body.quota as QuotaSnapshot[])[0].source, "codex");

		// The point of the flag is payload removed, so measure it instead of
		// asserting a number quoted from somewhere else. Compared against the
		// profile block rather than the whole response, so the assertion still
		// means something when more quota sources start answering.
		const full = await read({ include_quota: true });
		const profilesBytes = JSON.stringify(full.body.profiles, null, 2).length;
		const saved = full.text.length - only.text.length;
		assert.ok(
			saved >= profilesBytes * 0.95,
			`only_quota must remove the profile list it promises to drop: saved ${saved} of ${profilesBytes} profile bytes`,
		);
	} finally {
		if (previous === null) rmSync(QUOTA_CACHE_PATH, { force: true });
		else writeFileSync(QUOTA_CACHE_PATH, previous, "utf8");
	}
});

test("MCP idu_capabilities rejects a non-boolean include_quota", async () => {
	// An MCP client that stringifies its args must be told no, not silently
	// handed an off quota: "true" is not true, and truthiness would say yes.
	const res = (await handleMcpMethod("tools/call", {
		name: "idu_capabilities",
		arguments: { include_quota: "true" },
	})) as { isError: boolean; content: Array<{ text: string }> };

	assert.equal(res.isError, true);
	assert.match(res.content[0].text, /Schema validation failed for tool 'idu_capabilities'/);
});

test("IDU_HOME is injectable, so a run cannot write into the real home", async () => {
	const { spawnSync } = await import("node:child_process");
	const { fileURLToPath, pathToFileURL } = await import("node:url");
	const { dirname, join } = await import("node:path");
	const { mkdtempSync, rmSync, existsSync, readFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");

	// A child process, because IDU_HOME is a module constant resolved at import
	// time: a test that set the variable in its own body would be asserting
	// against a value the module already froze before the test ran. file://
	// URLs because a bare Windows path is not a valid ESM specifier.
	const srcDir = join(dirname(dirname(fileURLToPath(import.meta.url))), "src");
	const isolated = mkdtempSync(join(tmpdir(), "idu-home-"));
	try {
		const res = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import { IDU_HOME } from ${JSON.stringify(pathToFileURL(join(srcDir, "config.js")).href)};
import { recordDecision } from ${JSON.stringify(pathToFileURL(join(srcDir, "decision-ledger.js")).href)};
recordDecision({ projectId: "isolated-probe", decidedBy: "test", decision: "written by a child process" });
console.log(IDU_HOME);`,
			],
			{ env: { ...process.env, IDU_HOME: isolated }, encoding: "utf8" },
		);

		assert.equal(res.status, 0, res.stderr);
		assert.equal(
			res.stdout.trim(),
			isolated,
			"IDU_HOME must resolve from the environment when it is set",
		);

		const ledger = join(isolated, "decisions.jsonl");
		assert.ok(existsSync(ledger), "the child must write into the isolated home, not the user's");
		assert.match(readFileSync(ledger, "utf8"), /isolated-probe/);
	} finally {
		try { rmSync(isolated, { recursive: true, force: true }); } catch {}
	}
});

test("loadProfilesConfig treats the user file as authoritative when replaceDefaults is true", async () => {
	const { spawnSync } = await import("node:child_process");
	const { fileURLToPath, pathToFileURL } = await import("node:url");
	const { dirname, join } = await import("node:path");
	const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");

	// Child process: IDU_HOME is frozen at import time, so the profile file has to
	// exist before config.js loads.
	const srcDir = join(dirname(dirname(fileURLToPath(import.meta.url))), "src");
	const probe = () =>
		spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import { loadProfilesConfig } from ${JSON.stringify(pathToFileURL(join(srcDir, "config.js")).href)};
const keys = Object.keys(loadProfilesConfig().profiles).sort();
console.log(JSON.stringify(keys));`,
			],
			{ env: { ...process.env, IDU_HOME: home }, encoding: "utf8" },
		);

	let home = mkdtempSync(join(tmpdir(), "idu-profiles-"));
	try {
		writeFileSync(
			join(home, "profiles.json"),
			JSON.stringify({
				profiles: { "only-mine": { harness: "claude", model: "opus", permissions: "read-only" } },
			}),
			"utf8",
		);
		const merged = probe();
		assert.equal(merged.status, 0, merged.stderr);
		const mergedKeys: string[] = JSON.parse(merged.stdout.trim());
		assert.ok(mergedKeys.includes("only-mine"), "the user profile must load");
		assert.ok(mergedKeys.includes("work-1"), "without the flag, built-in defaults are merged in");
		assert.ok(mergedKeys.includes("explore-1"), "all canonical role slots from DEFAULT_PROFILES merge in");
	} finally {
		try { rmSync(home, { recursive: true, force: true }); } catch {}
	}

	home = mkdtempSync(join(tmpdir(), "idu-profiles-"));
	try {
		writeFileSync(
			join(home, "profiles.json"),
			JSON.stringify({
				replaceDefaults: true,
				profiles: { "only-mine": { harness: "claude", model: "opus", permissions: "read-only" } },
			}),
			"utf8",
		);
		const replaced = probe();
		assert.equal(replaced.status, 0, replaced.stderr);
		assert.deepEqual(
			JSON.parse(replaced.stdout.trim()),
			["only-mine"],
			"replaceDefaults:true must keep exactly the profiles the user wrote",
		);
	} finally {
		try { rmSync(home, { recursive: true, force: true }); } catch {}
	}
});

test("MCP idu_arbitrate evaluates options deterministically offline", async () => {
	delete process.env.IDU_WORKER;
	const prevKey = process.env.TYPESAFE_API_KEY;
	const prevJev = process.env.JEV_API_KEY;
	delete process.env.TYPESAFE_API_KEY;
	delete process.env.JEV_API_KEY;

	const isolated = mkdtempSync(join(tmpdir(), "idu-arb-test-"));
	// Point IDU_HOME at an empty temp dir so resolveTypeSafeApiKey/Endpoint cannot
	// reach the real ~/.idu/config.json (which may hold a live key and endpoint) and
	// the test stays hermetic with zero network I/O.
	const prevIduHome = process.env.IDU_HOME;
	process.env.IDU_HOME = isolated;
	try {
		const res = (await handleMcpMethod("tools/call", {
			name: "idu_arbitrate",
			arguments: {
				options: [
					{ id: "opt_low", description: "Low risk tweak" },
					{ id: "opt_high", description: "High risk debt mitigation", isHighRiskMitigation: true },
				],
				state_summary: "Testing offline deterministic arbitration",
				working_dir: isolated,
			},
		})) as { content: Array<{ type: string; text: string }> };

		assert.ok(res.content?.[0]?.text);
		const parsed = JSON.parse(res.content[0].text);
		assert.equal(parsed.selectedOptionId, "opt_high");
		assert.equal(parsed.source, "deterministic_fallback");

		// The autonomous decision must leave an auditable trace in the ledger (J).
		const ledgerPath = join(isolated, "decisions.jsonl");
		assert.ok(existsSync(ledgerPath), "idu_arbitrate must record the decision in the ledger");
		const ledgerText = readFileSync(ledgerPath, "utf8");
		assert.match(ledgerText, /"projectId":"arbitration"/);
		assert.match(ledgerText, /"targetId":"opt_high"/);
		assert.match(ledgerText, /idu_arbitrate\//);
	} finally {
		if (prevIduHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevIduHome;
		if (prevKey !== undefined) process.env.TYPESAFE_API_KEY = prevKey;
		if (prevJev !== undefined) process.env.JEV_API_KEY = prevJev;
		try { rmSync(isolated, { recursive: true, force: true }); } catch {}
	}
});

test("MCP idu_capabilities resolves named fleets and project bindings via fleet/project_path", async () => {
	delete process.env.IDU_WORKER;
	const isolated = mkdtempSync(join(tmpdir(), "idu-mcp-fleet-"));
	const prevIduHome = process.env.IDU_HOME;
	process.env.IDU_HOME = isolated;
	try {
		mkdirSync(join(isolated, "fleets"), { recursive: true });
		writeFileSync(
			join(isolated, "fleets", "perfil-20.json"),
			JSON.stringify({
				name: "perfil-20",
				replaceDefaults: true,
				profiles: {
					"work-1": { harness: "opencode", provider: "nan", model: "kimi-k3.1-pro", permissions: "workspace" },
				},
			}),
			"utf8",
		);

		const res = (await handleMcpMethod("tools/call", {
			name: "idu_capabilities",
			arguments: { fleet: "perfil-20" },
		})) as { content: Array<{ text: string }> };
		const parsed = JSON.parse(res.content[0].text) as {
			activeFleet?: string;
			fleetSource?: string;
			availableFleets?: string[];
			profiles: Record<string, { model?: string }>;
		};
		assert.equal(parsed.activeFleet, "perfil-20");
		assert.equal(parsed.fleetSource, "explicit");
		assert.ok(parsed.availableFleets?.includes("perfil-20"));
		assert.equal(parsed.profiles["work-1"]?.model, "kimi-k3.1-pro");
	} finally {
		if (prevIduHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevIduHome;
		try { rmSync(isolated, { recursive: true, force: true }); } catch {}
	}
});

test("MCP initialize advertises logging capability, wait returns stillRunning on short slice, getResult redacts secrets, and completion watcher emits notification", async () => {
	delete process.env.IDU_WORKER;

	const init = (await handleMcpMethod("initialize", {})) as {
		capabilities: { tools?: unknown; logging?: unknown };
	};
	assert.ok(init.capabilities.tools);
	assert.ok(init.capabilities.logging);

	mkdirSync(IDU_SESSIONS_DIR, { recursive: true });
	mkdirSync(IDU_LOGS_DIR, { recursive: true });
	const runId = `test-notify-${Date.now()}`;
	const sessionPath = join(IDU_SESSIONS_DIR, `${runId}.json`);
	const logPath = join(IDU_LOGS_DIR, `${runId}.log`);
	const synthSecret = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

	const baseRecord = {
		runId,
		sessionId: `sess-${runId}`,
		request: { task: "check", profile: "explore-1", workingDir: process.cwd() },
		profile: { harness: "pi", model: "test", permissions: "read-only" },
		command: "pi",
		args: [],
		pid: process.pid,
		runnerPid: process.pid,
		status: "running",
		exitCode: null,
		startedAt: new Date().toISOString(),
		logPath,
	};

	const notifications: McpWorkerNotificationParams[] = [];
	try {
		writeFileSync(sessionPath, JSON.stringify(baseRecord, null, 2), "utf8");
		writeFileSync(logPath, `Leaked token: ${synthSecret}\n`, "utf8");

		// Short-slice wait returns cleanly with stillRunning=true and waitTimedOut=true
		const waitRes = (await handleMcpMethod("tools/call", {
			name: "idu_worker",
			arguments: { action: "wait", run_id: runId, timeout_ms: 40 },
		})) as { isError?: boolean; content: Array<{ text: string }> };
		assert.notEqual(waitRes.isError, true);
		const waitParsed = JSON.parse(waitRes.content[0].text) as {
			status: string;
			stillRunning?: boolean;
			waitTimedOut?: boolean;
		};
		assert.equal(waitParsed.status, "running");
		assert.equal(waitParsed.stillRunning, true);
		assert.equal(waitParsed.waitTimedOut, true);

		// Defense-in-depth secret redaction on worker results
		const mgr = CrossCliProcessManager.getInstance();
		const verboseRes = mgr.getResult(runId, true);
		assert.ok(verboseRes);
		assert.ok(!verboseRes.stdout?.includes(synthSecret));
		assert.ok(!verboseRes.summary.includes(synthSecret));

		// Completion watcher emits redacted MCP notification when worker finishes
		setWorkerNotificationSink((params) => notifications.push(params));
		watchRunCompletion(runId, { pollIntervalMs: 25, maxWatchMs: 5_000 });
		assert.equal(notifications.length, 0);

		writeFileSync(
			sessionPath,
			JSON.stringify(
				{
					...baseRecord,
					status: "completed",
					exitCode: 0,
					completedAt: new Date().toISOString(),
					resultSummary: `Done using key ${synthSecret}`,
					notice: "untrusted lab text",
				},
				null,
				2,
			),
			"utf8",
		);

		for (let i = 0; i < 30 && notifications.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 30));
		}
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0].data.event, "worker_completed");
		assert.equal(notifications[0].data.runId, runId);
		assert.equal(notifications[0].data.status, "completed");
		assert.ok(!notifications[0].data.summary.includes(synthSecret));
		assert.equal(notifications[0].data.notice, "untrusted lab text", "a lab's warning travels with its text");
	} finally {
		stopAllRunWatchers();
		setWorkerNotificationSink(null);
		try { rmSync(sessionPath, { force: true }); } catch {}
		try { rmSync(logPath, { force: true }); } catch {}
	}
});

test("writeSessionRecordAtomic & getStatus redact secrets in request.task and args[], and idu_worker wait supports multi-run run_ids[]", async () => {
	delete process.env.IDU_WORKER;
	mkdirSync(IDU_SESSIONS_DIR, { recursive: true });
	mkdirSync(IDU_LOGS_DIR, { recursive: true });

	const stamp = Date.now();
	const runA = `test-multi-a-${stamp}`;
	const runB = `test-multi-b-${stamp}`;
	const sessA = join(IDU_SESSIONS_DIR, `${runA}.json`);
	const sessB = join(IDU_SESSIONS_DIR, `${runB}.json`);
	const logA = join(IDU_LOGS_DIR, `${runA}.log`);
	const logB = join(IDU_LOGS_DIR, `${runB}.log`);
	const synthKey = "sk-" + "proj-" + "SessionSecret9876543210ABCDEF";
	const synthWebhook = "LiveWebhookSecret987654321";

	try {
		const rawRecA = {
			runId: runA,
			sessionId: `sess-${runA}`,
			request: {
				task: `Inspect config with ${synthKey} and WEBHOOK_SECRET=${synthWebhook}`,
				profile: "explore-1",
				workingDir: process.cwd(),
			},
			profile: { harness: "pi", model: "test", permissions: "read-only" as const },
			command: "pi",
			args: ["--prompt", `Use ${synthKey}`],
			pid: process.pid,
			runnerPid: process.pid,
			status: "running" as const,
			exitCode: null,
			startedAt: new Date().toISOString(),
			logPath: logA,
		};
		const rawRecB = {
			...rawRecA,
			runId: runB,
			sessionId: `sess-${runB}`,
			logPath: logB,
		};

		writeFileSync(logA, "", "utf8");
		writeFileSync(logB, "", "utf8");
		writeSessionRecordAtomic(sessA, rawRecA);
		writeSessionRecordAtomic(sessB, rawRecB);

		// Persisted session JSON on disk MUST NOT contain raw secrets in task or args[]
		const persistedA = readFileSync(sessA, "utf8");
		assert.ok(!persistedA.includes(synthKey), "session JSON must redact request.task and args[]");
		assert.ok(!persistedA.includes(synthWebhook), "session JSON must redact env secret in task");

		const sanitized = sanitizeRunRecordForDisk(rawRecA);
		assert.ok(!sanitized.request.task.includes(synthKey));
		assert.ok(!sanitized.args.join(" ").includes(synthKey));

		// Both running: short-slice multi-run wait returns waitTimedOut=true, stillRunningCount=2
		const bothWait = (await handleMcpMethod("tools/call", {
			name: "idu_worker",
			arguments: { action: "wait", run_ids: [runA, runB], timeout_ms: 40 },
		})) as { isError?: boolean; content: Array<{ text: string }> };
		assert.notEqual(bothWait.isError, true);
		const bothParsed = JSON.parse(bothWait.content[0].text) as {
			completed: unknown[];
			running: Array<{ runId: string }>;
			stillRunningCount: number;
			waitTimedOut: boolean;
		};
		assert.equal(bothParsed.completed.length, 0);
		assert.equal(bothParsed.stillRunningCount, 2);
		assert.equal(bothParsed.waitTimedOut, true);

		// Complete runB while runA stays running: multi-run wait wakes immediately with runB
		writeSessionRecordAtomic(sessB, {
			...rawRecB,
			status: "completed",
			exitCode: 0,
			completedAt: new Date().toISOString(),
			resultSummary: `Completed safely without leaking ${synthKey}`,
		});

		const oneDone = (await handleMcpMethod("tools/call", {
			name: "idu_worker",
			arguments: { action: "wait", run_ids: [runA, runB], timeout_ms: 2_000 },
		})) as { isError?: boolean; content: Array<{ text: string }> };
		assert.notEqual(oneDone.isError, true);
		const oneParsed = JSON.parse(oneDone.content[0].text) as {
			completed: Array<{ runId: string; summary: string }>;
			running: Array<{ runId: string }>;
			stillRunningCount: number;
			waitTimedOut: boolean;
		};
		assert.equal(oneParsed.waitTimedOut, false);
		assert.equal(oneParsed.completed.length, 1);
		assert.equal(oneParsed.completed[0]?.runId, runB);
		assert.ok(!oneParsed.completed[0]?.summary.includes(synthKey));
		assert.equal(oneParsed.stillRunningCount, 1);
		assert.equal(oneParsed.running[0]?.runId, runA);
	} finally {
		for (const f of [sessA, sessB, logA, logB]) {
			try { rmSync(f, { force: true }); } catch {}
		}
	}
});

