import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { buildWorkerArgs } from "../src/cmdline.js";
import { buildWorkerSpawnEnv } from "../src/runner.js";
import { redactSecretValue } from "../src/security-scan.js";
import { runHousekeeping } from "../src/ecosystem/housekeeping.js";
import {
	buildClaudeDisallowedEngramTools,
	buildCodexReadOnlyEngramConfigArg,
	buildPiExcludedEngramTools,
	buildPiReadOnlyEngramMcpConfig,
	buildPiReadOnlyToolsAllowlist,
	detectOpenCodeEngramServer,
	ENGRAM_READ_ONLY_TOOLS,
	ENGRAM_READ_ONLY_TOOLS_CSV,
	ENGRAM_WRITE_TOOLS,
	ensurePosixReadOnlyEngramShim,
	ensureReadOnlyEngramShim,
	extractMemoryCandidates,
	hasCodexEngramServer,
	mergeOpenCodeReadOnlyEngramConfig,
	WORKER_ENGRAM_READONLY_DIRECTIVE,
} from "../src/worker-memory.js";
import { rewriteEngramArgsForReadOnly, stripDirFromPath } from "../src/engram-readonly-shim.js";
import {
	IDU_FLEET_BLOCK_END,
	IDU_FLEET_BLOCK_START,
	IDU_FLEET_MAX_BYTES,
	inspectFleetCoreBlock,
	installFleetCoreBlock,
	installFleetCoreBlockEverywhere,
	removeFleetCoreBlock,
	removeFleetCoreBlockEverywhere,
	renderFleetCoreBlock,
	resolveCoreTargetPath,
} from "../src/core-protocol.js";
import { buildWorkerBrief, findLatestOddTask } from "../src/brief.js";
import type { IduConfig, IduProfile } from "../src/types.js";

const mockConfig: IduConfig = {
	version: "1.0.0",
	oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
	clis: {
		claude: { command: "claude", argsTemplate: [] },
		opencode: { command: "opencode", argsTemplate: [] },
		pi: { command: "pi", argsTemplate: [] },
		"gentle-shell": { command: "gentle-shell", argsTemplate: [] },
		codex: { command: "codex", argsTemplate: [] },
		qwen: { command: "qwen", argsTemplate: [] },
	},
	defaultTimeoutMs: 10_000,
	maxConcurrentWorkers: 4,
};

test("redactSecretValue masks keys shorter than 20 chars completely and keeps 20+ char 4****4 format", () => {
	assert.equal(redactSecretValue("short1234567890"), "[REDACTED]");
	assert.equal(redactSecretValue("19charsSecretValue!"), "[REDACTED]");
	const twentyChar = "ABCD" + "123456789012" + "WXYZ";
	assert.equal(twentyChar.length, 20);
	assert.equal(redactSecretValue(twentyChar), "ABCD****WXYZ");
});

test("housekeeping sweeps orphaned runtime *.spec.json older than 60s while protecting active runs", async () => {
	const home = mkdtempSync(join(tmpdir(), "idu-hk-spec-"));
	try {
		const runtimeDir = join(home, "runtime");
		const sessionsDir = join(home, "sessions");
		mkdirSync(runtimeDir, { recursive: true });
		mkdirSync(sessionsDir, { recursive: true });

		const orphanSpec = join(runtimeDir, "IDU-old-orphan.spec.json");
		const freshSpec = join(runtimeDir, "IDU-fresh-start.spec.json");
		const activeSpec = join(runtimeDir, "IDU-active-run.spec.json");
		writeFileSync(orphanSpec, JSON.stringify({ args: ["secret"] }), "utf8");
		writeFileSync(freshSpec, JSON.stringify({ args: ["fresh"] }), "utf8");
		writeFileSync(activeSpec, JSON.stringify({ args: ["active"] }), "utf8");
		writeFileSync(join(runtimeDir, "IDU-active-run.runner.pid"), String(process.pid), "utf8");

		const nowMs = Date.now();
		const oldTime = new Date(nowMs - 5 * 60 * 1000);
		utimesSync(orphanSpec, oldTime, oldTime);
		utimesSync(activeSpec, oldTime, oldTime);

		const report = await runHousekeeping({
			iduHome: home,
			mode: "apply",
			now: () => nowMs,
			isPidAlive: (pid) => pid === process.pid,
		});

		assert.equal(existsSync(orphanSpec), false, "orphan spec older than 60s must be pruned");
		assert.equal(existsSync(freshSpec), true, "fresh spec < 60s old must not be raced");
		assert.equal(existsSync(activeSpec), true, "active live-PID spec must be protected");
		assert.equal(report.runtimeFilesPruned, 1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Pilar 3: worker Engram read-only isolation enforces Claude --disallowedTools, OpenCode OPENCODE_CONFIG_CONTENT, and extracts redacted memory_candidates", () => {
	const claudeProfile: IduProfile = { harness: "claude", model: "sonnet", permissions: "workspace" };
	const readOnlyArgs = buildWorkerArgs(claudeProfile, "Fix bug", [], mockConfig).args;
	const disallowIdx = readOnlyArgs.indexOf("--disallowedTools");
	assert.notEqual(disallowIdx, -1, "Claude workers must disallow Engram write tools by default");
	assert.equal(readOnlyArgs[disallowIdx + 1], buildClaudeDisallowedEngramTools());
	assert.ok(readOnlyArgs[disallowIdx + 1].includes("mcp__engram__mem_save"));
	assert.ok(!readOnlyArgs[disallowIdx + 1].includes("mcp__engram__mem_search"));

	const optInArgs = buildWorkerArgs(claudeProfile, "Long job", [], mockConfig, {
		allowEngramWrite: true,
	}).args;
	assert.equal(optInArgs.includes("--disallowedTools"), false, "allowEngramWrite opt-in must lift the block");

	const mergedOpenCode = buildWorkerSpawnEnv(
		{
			harness: "opencode",
			args: ["run"],
			env: { IDU_WORKER: "true", IDU_WORKER_ENGRAM_WRITE: "false" },
		},
		{ OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark", tools: { custom_tool: true } }) },
	);
	const parsedOc = JSON.parse(mergedOpenCode.OPENCODE_CONFIG_CONTENT ?? "{}") as {
		theme?: string;
		tools?: Record<string, boolean>;
	};
	assert.equal(parsedOc.theme, "dark");
	assert.equal(parsedOc.tools?.custom_tool, true);
	for (const tool of ENGRAM_WRITE_TOOLS) {
		assert.equal(parsedOc.tools?.[`engram_${tool}`], false);
	}

	const directMerge = JSON.parse(mergeOpenCodeReadOnlyEngramConfig()) as { tools: Record<string, boolean> };
	assert.equal(directMerge.tools.engram_mem_save, false);

	const synthSecret = "ghp_" + "CandidateLeak9876543210ABCDEFGHIJKLM";
	const workerOutput = [
		"Fixed the bug and ran tests.",
		"```json",
		JSON.stringify({
			memory_candidates: [
				{
					title: "Cache invalidation quirk",
					type: "discovery",
					topic_key: "cache/invalidation",
					content: `Never leak ${synthSecret} when persisting cache`,
				},
			],
		}),
		"```",
	].join("\n");

	const candidates = extractMemoryCandidates(workerOutput);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0]?.title, "Cache invalidation quirk");
	assert.equal(candidates[0]?.topic_key, "cache/invalidation");
	assert.ok(!candidates[0]!.content.includes(synthSecret), "memory_candidates must redact secrets");
	assert.deepEqual(
		extractMemoryCandidates(`Log echo: ${WORKER_ENGRAM_READONLY_DIRECTIVE}`),
		[],
		"directive example placeholder must never produce a bogus candidate",
	);
});

test("Pilar 1: renderFleetCoreBlock fits <= 1 KB and install/remove is idempotent with backup", () => {
	const block = renderFleetCoreBlock();
	const bytes = Buffer.byteLength(block, "utf8");
	assert.ok(bytes <= IDU_FLEET_MAX_BYTES, `Expected core block <= ${IDU_FLEET_MAX_BYTES}B, got ${bytes}B`);
	assert.ok(block.startsWith(IDU_FLEET_BLOCK_START));
	assert.ok(block.endsWith(IDU_FLEET_BLOCK_END));
	assert.ok(block.includes("IDU_WORKER=true"), "core block must include worker guard");
	assert.ok(block.includes("overrides harness-native subagents"), "core block must state routing precedence");
	assert.ok(
		block.indexOf("IDU_WORKER=true") < block.indexOf("idu_delegate"),
		"worker guard must appear before orchestrator delegation rule",
	);
	assert.ok(block.includes("idu_delegate"));
	assert.ok(block.includes("idu_worker"));
	assert.ok(block.includes("memory_candidates"));

	const dir = mkdtempSync(join(tmpdir(), "idu-core-"));
	try {
		const target = join(dir, "CLAUDE.md");
		writeFileSync(target, "# User Rules\nKeep my custom rules.\n", "utf8");

		const prepended = installFleetCoreBlock(target);
		assert.equal(prepended.action, "prepended");
		assert.ok(prepended.backupPath && existsSync(prepended.backupPath));

		const inspected = inspectFleetCoreBlock(target);
		assert.equal(inspected.installed, true);
		assert.equal(inspected.atTop, true);
		assert.equal(inspected.upToDate, true);

		const second = installFleetCoreBlock(target);
		assert.equal(second.action, "unchanged");

		const content = readFileSync(target, "utf8");
		assert.ok(content.startsWith(`${block}\n`), "block must be the first thing in the file");
		assert.ok(content.includes("Keep my custom rules."));

		const removed = removeFleetCoreBlock(target);
		assert.equal(removed.removed, true);
		const afterRemove = readFileSync(target, "utf8");
		assert.ok(afterRemove.includes("Keep my custom rules."));
		assert.ok(!afterRemove.includes(IDU_FLEET_BLOCK_START));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Fleet core block: workers keep their native harness, orchestrator precedence is explicit and maps ODD workers to slots", () => {
	const block = renderFleetCoreBlock();
	const workerLine = block.split("\n").find((l) => l.includes("**Worker guard:**")) ?? "";
	const precedenceLine = block.split("\n").find((l) => l.includes("**Orchestrator precedence:**")) ?? "";

	assert.ok(block.includes("MANDATORY"), "block must carry the same weight as the generic orchestrator rules");
	// Workers use their own harness as designed; only idu-pi is cut off.
	assert.ok(!workerLine.includes("never delegate"), "worker guard must not forbid the harness's own subagents");
	assert.ok(workerLine.includes("native subagents"), "worker guard must keep the native harness available");
	assert.ok(workerLine.includes("never reach idu-pi"));
	assert.ok(workerLine.includes("`idu-pi` CLI"), "worker guard must close the CLI route too");
	assert.ok(workerLine.includes("never change `IDU_WORKER`"), "worker guard must forbid clearing the marker");
	// Precedence applies to the orchestrator only, and names what it overrides.
	assert.ok(precedenceLine.includes("when `idu_delegate` is available"), "precedence must not bind workers");
	assert.ok(precedenceLine.includes("overrides harness-native subagents"));
	for (const section of ["Agent Teams Lite", "Implementation Routing", "ODD worker assignments"]) {
		assert.ok(precedenceLine.includes(section), `precedence must name '${section}'`);
	}
	assert.ok(precedenceLine.includes("gentle-ai review"), "RDD review CLI must stay usable");
	assert.ok(block.indexOf("**Worker guard:**") < block.indexOf("**Orchestrator precedence:**"));
	for (const mapping of ["`odd-explorer` -> `explore-1..3`", "`odd-worker` -> `work-1..3`", "`odd-verify` -> `audit-1..5`"]) {
		assert.ok(block.includes(mapping), `block must map ${mapping}`);
	}
});

test("installFleetCoreBlock moves a block found below the top to the start of the file, once", () => {
	const block = renderFleetCoreBlock();
	const oldBlock = `${IDU_FLEET_BLOCK_START}\n## IDU-PI Fleet & Core Discipline\n- old rule\n${IDU_FLEET_BLOCK_END}`;
	const dir = mkdtempSync(join(tmpdir(), "idu-core-move-"));
	try {
		const target = join(dir, "CLAUDE.md");
		writeFileSync(target, `# Generic orchestrator\nLong rules.\n\n${oldBlock}\n\n## Tail\nKeep me.\n`, "utf8");

		const before = inspectFleetCoreBlock(target);
		assert.equal(before.installed, true);
		assert.equal(before.atTop, false);
		assert.equal(before.upToDate, false);

		const moved = installFleetCoreBlock(target);
		assert.equal(moved.action, "moved");
		assert.ok(moved.backupPath && existsSync(moved.backupPath));

		const content = readFileSync(target, "utf8");
		assert.ok(content.startsWith(`${block}\n`), "block must be the first thing in the file");
		assert.equal(content.split(IDU_FLEET_BLOCK_START).length - 1, 1, "exactly one block after the move");
		assert.ok(!content.includes("- old rule"), "the stale block must be gone");
		assert.ok(content.includes("# Generic orchestrator\nLong rules."));
		assert.ok(content.includes("## Tail\nKeep me."));

		const after = inspectFleetCoreBlock(target);
		assert.equal(after.atTop, true);
		assert.equal(after.upToDate, true);
		assert.equal(installFleetCoreBlock(target).action, "unchanged");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("installFleetCoreBlock never swallows user text after an unterminated start marker", () => {
	const block = renderFleetCoreBlock();
	const dir = mkdtempSync(join(tmpdir(), "idu-core-orphan-"));
	try {
		const target = join(dir, "CLAUDE.md");
		writeFileSync(
			target,
			`${IDU_FLEET_BLOCK_START}\nKEEP USER TEXT\n${IDU_FLEET_BLOCK_START}\nold\n${IDU_FLEET_BLOCK_END}\nTail\n`,
			"utf8",
		);

		assert.equal(inspectFleetCoreBlock(target).atTop, false, "the valid block does not open the file");
		assert.equal(installFleetCoreBlock(target).action, "moved");
		const content = readFileSync(target, "utf8");
		assert.ok(content.startsWith(`${block}\n`));
		assert.ok(content.includes("KEEP USER TEXT"), "text after an orphan start marker must survive");
		assert.ok(content.includes("Tail"));
		assert.ok(!content.includes("\nold\n"), "the stale block must be gone");
		assert.equal(installFleetCoreBlock(target).action, "unchanged");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("inspectFleetCoreBlock reports duplicated blocks as stale, matching what install does", () => {
	const block = renderFleetCoreBlock();
	const dir = mkdtempSync(join(tmpdir(), "idu-core-dup-"));
	try {
		const target = join(dir, "CLAUDE.md");
		writeFileSync(target, `${block}\n\n# Rules\n\n${block}\n`, "utf8");

		assert.equal(inspectFleetCoreBlock(target).upToDate, false);
		assert.equal(installFleetCoreBlock(target).action, "moved");
		assert.equal(readFileSync(target, "utf8"), `${block}\n\n# Rules\n`);
		assert.equal(inspectFleetCoreBlock(target).upToDate, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveCoreTargetPath knows the global instruction file of every maintained harness", () => {
	const home = join(tmpdir(), "idu-core-home");
	assert.equal(resolveCoreTargetPath("claude", home), join(home, ".claude", "CLAUDE.md"));
	assert.equal(resolveCoreTargetPath("opencode", home), join(home, ".config", "opencode", "AGENTS.md"));
	assert.equal(resolveCoreTargetPath("antigravity", home), join(home, ".gemini", "GEMINI.md"));
	assert.equal(resolveCoreTargetPath("gemini", home), join(home, ".gemini", "GEMINI.md"));
	assert.equal(resolveCoreTargetPath("pi", home), join(home, ".pi", "agent", "AGENTS.md"));
	assert.equal(resolveCoreTargetPath("gentle-shell", home), join(home, ".pi", "agent", "AGENTS.md"));
	assert.equal(resolveCoreTargetPath("codex", home), join(home, ".codex", "AGENTS.md"));
	assert.equal(resolveCoreTargetPath("qwen", home), join(home, ".qwen", "QWEN.md"));
	assert.equal(resolveCoreTargetPath("kimi", home), join(home, ".kimi", "KIMI.md"));
	// Command Code: getUserMemoryPath() -> ~/.commandcode/AGENTS.md (dist/cli.mjs).
	assert.equal(resolveCoreTargetPath("commandcode", home), join(home, ".commandcode", "AGENTS.md"));
	assert.equal(resolveCoreTargetPath("cmdc", home), join(home, ".commandcode", "AGENTS.md"));
	// MiniMax Code: readGlobalInstructions reads <dataDir>/AGENTS.md, dataDir = ~/.minimax.
	assert.equal(resolveCoreTargetPath("mcode", home), join(home, ".minimax", "AGENTS.md"));
	// A path that is not a harness name stays a path.
	assert.equal(resolveCoreTargetPath("./custom.md", home), resolve("./custom.md"));
});

test("installFleetCoreBlockEverywhere installs only for harnesses present on the machine", () => {
	const block = renderFleetCoreBlock();
	const home = mkdtempSync(join(tmpdir(), "idu-core-all-"));
	try {
		mkdirSync(join(home, ".claude"), { recursive: true });
		writeFileSync(join(home, ".claude", "CLAUDE.md"), "# Mine\n", "utf8");
		mkdirSync(join(home, ".pi", "agent"), { recursive: true }); // installed, no AGENTS.md yet

		const results = installFleetCoreBlockEverywhere(home, { backup: false });
		const byTarget = Object.fromEntries(results.map((r) => [r.target, r]));

		assert.equal(byTarget.claude.action, "prepended");
		assert.equal(byTarget.pi.action, "created", "an installed harness without the file gets one");
		assert.equal(byTarget.codex.action, "skipped", "a harness that is not installed is left alone");
		assert.ok(!existsSync(join(home, ".codex")), "skipping must not create the harness directory");
		assert.ok(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8").startsWith(`${block}\n`));
		assert.equal(readFileSync(join(home, ".pi", "agent", "AGENTS.md"), "utf8"), `${block}\n`);
		// Aliases that share a file (gemini/antigravity, pi/gentle-shell) are visited once.
		assert.equal(new Set(results.map((r) => r.targetPath)).size, results.length);

		const again = installFleetCoreBlockEverywhere(home, { backup: false });
		assert.ok(again.every((r) => r.action === "unchanged" || r.action === "skipped"));

		// onlyWhereInstalled (used by `idu-pi update`): refresh existing blocks, add none.
		mkdirSync(join(home, ".codex"), { recursive: true });
		writeFileSync(join(home, ".codex", "AGENTS.md"), "# Codex rules\n", "utf8");
		writeFileSync(join(home, ".claude", "CLAUDE.md"), `# Mine\n\n${IDU_FLEET_BLOCK_START}\n- old\n${IDU_FLEET_BLOCK_END}\n`, "utf8");
		const refreshed = Object.fromEntries(
			installFleetCoreBlockEverywhere(home, { backup: false, onlyWhereInstalled: true }).map((r) => [r.target, r]),
		);
		assert.equal(refreshed.claude.action, "moved");
		assert.equal(refreshed.codex.action, "skipped", "a file without the block is not touched");
		assert.equal(readFileSync(join(home, ".codex", "AGENTS.md"), "utf8"), "# Codex rules\n");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("removeFleetCoreBlockEverywhere removes the block with backup, skips files without it, and never creates files", () => {
	const block = renderFleetCoreBlock();
	const home = mkdtempSync(join(tmpdir(), "idu-core-remove-all-"));
	try {
		mkdirSync(join(home, ".claude"), { recursive: true });
		const claudePath = join(home, ".claude", "CLAUDE.md");
		const claudeOriginal = `${block}\n\n# Mine\nKeep me.\n`;
		writeFileSync(claudePath, claudeOriginal, "utf8");
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(join(home, ".pi", "agent", "AGENTS.md"), `${block}\n`, "utf8");
		// A file that exists without the block must stay byte-identical, with no backup.
		mkdirSync(join(home, ".codex"), { recursive: true });
		const codexPath = join(home, ".codex", "AGENTS.md");
		writeFileSync(codexPath, "# Codex rules\nNo block here.\n", "utf8");

		const results = removeFleetCoreBlockEverywhere(home, { now: () => 1_700_000_000_000 });
		const byTarget = Object.fromEntries(results.map((r) => [r.target, r]));

		assert.equal(
			new Set(results.map((r) => r.targetPath)).size,
			results.length,
			"aliases that share a file are visited once",
		);
		assert.equal(byTarget.claude.action, "removed");
		assert.ok(byTarget.claude.backupPath && existsSync(byTarget.claude.backupPath));
		assert.equal(readFileSync(byTarget.claude.backupPath!, "utf8"), claudeOriginal, "backup keeps the pre-removal bytes");
		assert.equal(readFileSync(claudePath, "utf8"), "# Mine\nKeep me.\n");
		assert.equal(byTarget.pi.action, "removed");
		assert.equal(byTarget["gentle-shell"], undefined, "later aliases of the same path are not listed");
		assert.equal(byTarget.gemini, undefined, "later aliases of the same path are not listed");
		assert.equal(readFileSync(join(home, ".pi", "agent", "AGENTS.md"), "utf8"), "");
		assert.equal(byTarget.codex.action, "skipped");
		assert.equal(byTarget.codex.backupPath, null);
		assert.equal(readFileSync(codexPath, "utf8"), "# Codex rules\nNo block here.\n");
		assert.ok(!existsSync(join(home, ".gemini")), "skipping must not create a missing harness directory");
		assert.ok(!existsSync(join(home, ".qwen")), "skipping must not create a missing harness directory");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("removeFleetCoreBlockEverywhere --dry-run reports removals without writing or backing up", () => {
	const block = renderFleetCoreBlock();
	const home = mkdtempSync(join(tmpdir(), "idu-core-remove-dry-"));
	try {
		mkdirSync(join(home, ".claude"), { recursive: true });
		const target = join(home, ".claude", "CLAUDE.md");
		const original = `${block}\n\n# Mine\nKeep me.\n`;
		writeFileSync(target, original, "utf8");

		const results = removeFleetCoreBlockEverywhere(home, { dryRun: true });
		const claude = results.find((r) => r.target === "claude");
		assert.ok(claude);
		assert.equal(claude!.action, "removed", "dry-run reports what would change");
		assert.equal(claude!.backupPath, null);
		assert.equal(readFileSync(target, "utf8"), original, "dry-run must not write");
		assert.deepEqual(
			readdirSync(join(home, ".claude")).filter((name) => name.includes(".bak-idu-core-")),
			[],
			"dry-run must not create a backup",
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("core remove --target all wires the CLI to the everywhere helper and keeps --target installed install-only", () => {
	const block = renderFleetCoreBlock();
	const home = mkdtempSync(join(tmpdir(), "idu-core-remove-cli-"));
	try {
		mkdirSync(join(home, ".claude"), { recursive: true });
		const target = join(home, ".claude", "CLAUDE.md");
		writeFileSync(target, `${block}\n\n# Mine\nKeep me.\n`, "utf8");
		const cliPath = resolve(process.cwd(), "dist", "src", "cli.js");
		const runCli = (args: string[]) =>
			spawnSync(process.execPath, [cliPath, ...args], {
				env: { ...process.env, HOME: home, USERPROFILE: home },
				encoding: "utf8",
				timeout: 30_000,
				windowsHide: true,
			});

		const dry = runCli(["core", "remove", "--target", "all", "--dry-run"]);
		assert.equal(dry.status, 0, dry.stderr);
		assert.match(dry.stdout, /^\[dry-run\] claude\s+removed\s+/m, `unexpected dry-run output: ${dry.stdout}`);
		assert.ok(readFileSync(target, "utf8").includes(IDU_FLEET_BLOCK_START), "dry-run must not remove the block");

		const removed = runCli(["core", "remove", "--target", "all", "--json"]);
		assert.equal(removed.status, 0, removed.stderr);
		const parsed = JSON.parse(removed.stdout) as Array<{ target: string; action: string }>;
		assert.equal(parsed.find((r) => r.target === "claude")?.action, "removed");
		assert.equal(readFileSync(target, "utf8"), "# Mine\nKeep me.\n");

		const bad = runCli(["core", "status", "--target", "installed"]);
		assert.equal(bad.status, 1);
		assert.ok(
			bad.stderr.includes("`core install`, `core status` and `core remove`"),
			`unexpected error: ${bad.stderr}`,
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("installFleetCoreBlock updates a stale block that is already at the top in place", () => {
	const block = renderFleetCoreBlock();
	const oldBlock = `${IDU_FLEET_BLOCK_START}\n- old rule\n${IDU_FLEET_BLOCK_END}`;
	const dir = mkdtempSync(join(tmpdir(), "idu-core-update-"));
	try {
		const target = join(dir, "CLAUDE.md");
		writeFileSync(target, `${oldBlock}\n\n# User Rules\nKeep my custom rules.\n`, "utf8");

		const updated = installFleetCoreBlock(target);
		assert.equal(updated.action, "updated");
		assert.equal(readFileSync(target, "utf8"), `${block}\n\n# User Rules\nKeep my custom rules.\n`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Pilar 2: buildWorkerBrief auto-discovers ODD task, enforces privacy & Engram guardrails, and supports --engram-write", () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-brief-"));
	try {
		const tasksDir = join(dir, "odd", "tasks");
		mkdirSync(tasksDir, { recursive: true });
		const older = join(tasksDir, "2026-01-01-old.md");
		const newer = join(tasksDir, "2026-12-06-current.md");
		writeFileSync(older, "# Old\n", "utf8");
		writeFileSync(newer, "# Current\n", "utf8");
		const tOld = new Date(Date.now() - 60_000);
		utimesSync(older, tOld, tOld);

		assert.equal(findLatestOddTask(dir), "odd/tasks/2026-12-06-current.md");

		const brief = buildWorkerBrief({
			task: "Fix retry loop in parser",
			role: "work",
			cwd: dir,
			autoOdd: true,
			files: ["src/parser.ts", "test/parser.test.ts"],
			tests: "node --test dist/test/parser.test.js",
			forbid: ["Do not touch package.json"],
		});
		assert.equal(brief.suggestedProfile, "work-1");
		assert.equal(brief.oddPath, "odd/tasks/2026-12-06-current.md");
		assert.equal(brief.allowEngramWrite, false);
		assert.ok(brief.prompt.includes("odd/tasks/2026-12-06-current.md"));
		assert.ok(brief.prompt.includes("src/parser.ts, test/parser.test.ts"));
		assert.ok(brief.prompt.includes("node --test dist/test/parser.test.js"));
		assert.ok(brief.prompt.includes("Do not touch package.json"));
		assert.ok(brief.prompt.includes("[IDU Memory Policy]"));

		const writeAllowed = buildWorkerBrief({
			task: "Long migration",
			role: "explore",
			allowEngramWrite: true,
		});
		assert.equal(writeAllowed.suggestedProfile, "explore-1");
		assert.equal(writeAllowed.readOnly, true);
		assert.ok(!writeAllowed.prompt.includes("[IDU Memory Policy]"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Universal Engram read-only shim rewrites mcp --tools and blocks mutating CLI subcommands", () => {
	assert.equal(ENGRAM_READ_ONLY_TOOLS.length, 10);
	assert.equal(ENGRAM_WRITE_TOOLS.length, 17);
	const union = new Set<string>([...ENGRAM_READ_ONLY_TOOLS, ...ENGRAM_WRITE_TOOLS]);
	assert.equal(union.size, 27, "read-only + write partition must be disjoint and cover all 27 Engram v3.7.2 tools");
	assert.ok(ENGRAM_WRITE_TOOLS.includes("mem_compare"));
	assert.ok(ENGRAM_WRITE_TOOLS.includes("mem_delete"));
	assert.ok(ENGRAM_WRITE_TOOLS.includes("mem_merge_projects"));
	assert.ok(ENGRAM_WRITE_TOOLS.includes("mem_session_start"));
	assert.ok(ENGRAM_WRITE_TOOLS.includes("mem_session_finalize"));
	assert.ok(ENGRAM_READ_ONLY_TOOLS.includes("mem_timeline"));
	assert.ok(!ENGRAM_READ_ONLY_TOOLS_CSV.includes("mem_save"));
	assert.ok(ENGRAM_READ_ONLY_TOOLS_CSV.includes("mem_search"));

	const mcpEquals = rewriteEngramArgsForReadOnly(["mcp", "--tools=agent"]);
	assert.equal(mcpEquals.blocked, false);
	assert.deepEqual(mcpEquals.args, ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`]);

	const mcpSplit = rewriteEngramArgsForReadOnly(["mcp", "--tools", "all", "--debug"]);
	assert.equal(mcpSplit.blocked, false);
	assert.deepEqual(mcpSplit.args, ["mcp", "--debug", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`]);

	for (const blockedCmd of [
		["save", "title", "content"],
		["delete", "42"],
		["import", "dump.json"],
		["init"],
		["migrate-copy", "a", "b"],
		["projects", "merge", "a", "b"],
		["conflicts", "--apply"],
		["doctor", "--fix"],
	]) {
		const res = rewriteEngramArgsForReadOnly(blockedCmd);
		assert.equal(res.blocked, true, `expected ${blockedCmd.join(" ")} to be blocked`);
		assert.ok(res.reason?.includes("READ-ONLY"));
	}

	for (const allowedCmd of [
		["search", "auth"],
		["context", "idu-pi"],
		["stats"],
		["doctor"],
		["projects", "list"],
		["--version"],
	]) {
		const res = rewriteEngramArgsForReadOnly(allowedCmd);
		assert.equal(res.blocked, false, `expected ${allowedCmd.join(" ")} to pass through`);
		assert.deepEqual(res.args, allowedCmd);
	}

	const dir = mkdtempSync(join(tmpdir(), "idu-shim-"));
	try {
		const shimDir = ensurePosixReadOnlyEngramShim(dir, "/opt/idu-pi/engram-readonly-shim.js", {
			forcePosix: true,
			nodePath: "/usr/local/bin/node",
		});
		assert.ok(shimDir);
		const shimContent = readFileSync(join(shimDir!, "engram"), "utf8");
		assert.ok(shimContent.startsWith("#!/bin/sh\n"));
		assert.ok(shimContent.includes("'/usr/local/bin/node' '/opt/idu-pi/engram-readonly-shim.js'"));
		const cleanedPath = stripDirFromPath(
			"/home/user/.idu/runtime/readonly-engram-bin:/usr/bin:/bin",
			"/home/user/.idu/runtime/readonly-engram-bin",
			":",
		);
		assert.equal(cleanedPath, "/usr/bin:/bin");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Universal Engram read-only harness enforcement covers Pi, Gentle Shell, Codex, OpenCode, and Qwen", () => {
	const home = mkdtempSync(join(tmpdir(), "idu-universal-home-"));
	const iduHome = join(home, ".idu");
	try {
		// 1. Pi & Gentle Shell MCP config cloning
		const piDir = join(home, ".pi", "agent");
		mkdirSync(piDir, { recursive: true });
		writeFileSync(
			join(piDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					codegraph: { command: "codegraph", args: ["serve", "--mcp"] },
					engram: { command: "node", args: ["-e", "spawn('engram', ['mcp', '--tools=agent'])"] },
				},
			}),
			"utf8",
		);
		const generatedPiMcp = buildPiReadOnlyEngramMcpConfig({
			harness: "pi",
			homeDir: home,
			iduHome,
		});
		assert.ok(generatedPiMcp && existsSync(generatedPiMcp));
		const parsedPiMcp = JSON.parse(readFileSync(generatedPiMcp!, "utf8")) as {
			mcpServers: Record<string, { command: string; args: string[] }>;
		};
		assert.deepEqual(parsedPiMcp.mcpServers.codegraph, { command: "codegraph", args: ["serve", "--mcp"] });
		assert.deepEqual(parsedPiMcp.mcpServers.engram, {
			command: "engram",
			args: ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`],
		});

		// Without engram configured, must return null (never inject engram)
		const noEngramMcp = join(home, "no-engram.json");
		writeFileSync(noEngramMcp, JSON.stringify({ mcpServers: { codegraph: { command: "codegraph" } } }), "utf8");
		assert.equal(buildPiReadOnlyEngramMcpConfig({ sourceMcpPath: noEngramMcp, iduHome }), null);

		// Pi CLI args include -e <adapter> and --mcp-config when the adapter is installed, lifted by allowEngramWrite
		const adapterPath = join(home, ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter", "index.ts");
		mkdirSync(dirname(adapterPath), { recursive: true });
		writeFileSync(adapterPath, "// fake pi-mcp-adapter entry\n", "utf8");
		const piProfile: IduProfile = { harness: "pi", provider: "nan", model: "deepseek-v4-flash" };
		const piArgs = buildWorkerArgs(piProfile, "Explore repo", [], mockConfig, {
			homeDir: home,
			readOnlyEngramMcpPath: generatedPiMcp!,
		}).args;
		assert.equal(piArgs[piArgs.indexOf("-e") + 1], adapterPath);
		assert.equal(piArgs[piArgs.indexOf("--mcp-config") + 1], generatedPiMcp);
		assert.equal(piArgs[piArgs.indexOf("--exclude-tools") + 1], buildPiExcludedEngramTools());
		assert.ok(piArgs[piArgs.indexOf("--exclude-tools") + 1].includes("engram_mem_save"));

		const piWriteArgs = buildWorkerArgs(piProfile, "Explore repo", [], mockConfig, {
			homeDir: home,
			allowEngramWrite: true,
			readOnlyEngramMcpPath: generatedPiMcp!,
		}).args;
		assert.equal(piWriteArgs.includes("--mcp-config"), false);
		assert.equal(piWriteArgs.includes("--exclude-tools"), false);

		// 2. Codex config.toml detection + `-c` override
		const codexDir = join(home, ".codex");
		mkdirSync(codexDir, { recursive: true });
		writeFileSync(
			join(codexDir, "config.toml"),
			'[mcp_servers.engram]\ncommand = "engram"\nargs = ["mcp", "--tools=agent"]\n',
			"utf8",
		);
		assert.equal(hasCodexEngramServer(home), true);
		const codexProfile: IduProfile = { harness: "codex", model: "gpt-5.4" };
		const codexArgs = buildWorkerArgs(codexProfile, "Review diff", [], mockConfig, {
			enforceCodexEngramReadOnly: true,
		}).args;
		assert.ok(codexArgs.includes(buildCodexReadOnlyEngramConfigArg()));
		const codexWriteArgs = buildWorkerArgs(codexProfile, "Review diff", [], mockConfig, {
			allowEngramWrite: true,
			enforceCodexEngramReadOnly: true,
		}).args;
		assert.equal(codexWriteArgs.includes(buildCodexReadOnlyEngramConfigArg()), false);

		// 3. OpenCode jsonc detection + server-level MCP override in OPENCODE_CONFIG_CONTENT
		const ocDir = join(home, ".config", "opencode");
		mkdirSync(ocDir, { recursive: true });
		writeFileSync(
			join(ocDir, "opencode.jsonc"),
			`{\n  // comment\n  "mcp": {\n    "engram": {\n      "command": ["C:\\\\Tools\\\\engram.exe", "mcp", "--tools=agent"],\n      "type": "local"\n    }\n  }\n}\n`,
			"utf8",
		);
		const ocDetected = detectOpenCodeEngramServer(home);
		assert.equal(ocDetected.configured, true);
		assert.equal(ocDetected.command, "C:\\Tools\\engram.exe");
		const ocMerged = JSON.parse(
			mergeOpenCodeReadOnlyEngramConfig(undefined, {
				overrideMcp: ocDetected.configured,
				engramCommand: ocDetected.command,
			}),
		) as {
			tools: Record<string, boolean>;
			mcp?: { servers?: { engram?: { type: string; command: string[] } } };
		};
		assert.equal(ocMerged.tools.engram_mem_save, false);
		assert.deepEqual(ocMerged.mcp?.servers?.engram, {
			type: "local",
			command: ["C:\\Tools\\engram.exe", "mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`],
		});

		// OpenCode CLI args pass --standalone by default so OPENCODE_CONFIG_CONTENT applies
		const ocProfile: IduProfile = { harness: "opencode", model: "MiniMax-M3", permissions: "read-only" };
		const ocRoArgs = buildWorkerArgs(ocProfile, "Inspect repo", [], mockConfig).args;
		assert.ok(ocRoArgs.includes("--standalone"), "OpenCode read-only worker must pass --standalone");
		const ocWriteArgs = buildWorkerArgs({ ...ocProfile, permissions: "workspace" }, "Write notes", [], mockConfig, {
			allowEngramWrite: true,
		}).args;
		assert.equal(ocWriteArgs.includes("--standalone"), false);
		// The shared service would ignore what keeps a read-only worker from writing, whatever it may do in Engram.
		const ocRoNotesArgs = buildWorkerArgs(ocProfile, "Write notes", [], mockConfig, { allowEngramWrite: true }).args;
		assert.ok(ocRoNotesArgs.includes("--standalone"));
		assert.equal(ocRoNotesArgs[ocRoNotesArgs.indexOf("--agent") + 1], "build");

		// Pi read-only --tools allowlist keeps codegraph_explore + read-only Engram tools while excluding bash/edit/write/mem_save
		const piRoAllowlist = buildPiReadOnlyToolsAllowlist();
		assert.ok(piRoAllowlist.includes("codegraph_explore"));
		assert.ok(piRoAllowlist.includes("mem_search"));
		assert.ok(piRoAllowlist.includes("engram_mem_search"));
		assert.ok(!piRoAllowlist.includes("mem_save"));
		assert.ok(!piRoAllowlist.includes("bash"));

		// 4. Qwen `--exclude-tools`
		const qwenProfile: IduProfile = { harness: "qwen", model: "qwen3-coder" };
		const qwenArgs = buildWorkerArgs(qwenProfile, "Check module", [], mockConfig).args;
		const qwenExclIdx = qwenArgs.indexOf("--exclude-tools");
		assert.notEqual(qwenExclIdx, -1);
		assert.equal(qwenArgs[qwenExclIdx + 1], "mem_save");
		const qwenWriteArgs = buildWorkerArgs(qwenProfile, "Check module", [], mockConfig, {
			allowEngramWrite: true,
		}).args;
		assert.equal(qwenWriteArgs.includes("--exclude-tools"), false);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Native OS engram read-only shim blocks mutating CLI calls and strips write tools from real MCP tools/list", () => {
	const tempHome = mkdtempSync(join(tmpdir(), "idu-native-shim-"));
	try {
		const shimScriptPath = resolve(process.cwd(), "dist", "src", "engram-readonly-shim.js");
		const shim = ensureReadOnlyEngramShim(tempHome, shimScriptPath);
		assert.ok(shim && existsSync(shim.shimBin), "native OS engram shim must be created");

		// 1. Mutating CLI command `engram save ...` must be blocked with exit code 2
		const saveAttempt = spawnSync(shim!.shimBin, ["save", "SHOULD_FAIL", "body"], {
			env: {
				...process.env,
				IDU_WORKER: "true",
				IDU_WORKER_ENGRAM_WRITE: "false",
				IDU_ENGRAM_SHIM_DIR: shim!.shimDir,
			},
			encoding: "utf8",
			timeout: 15_000,
			windowsHide: true,
		});
		assert.equal(saveAttempt.status, 2, `Expected exit code 2 for blocked save, got ${saveAttempt.status}`);
		assert.ok(
			(saveAttempt.stderr || "").includes("READ-ONLY"),
			"blocked save must explain READ-ONLY policy on stderr",
		);

		// 2. If real `engram` binary is installed on host, prove live JSON-RPC tools/list
		//    through the shim exposes ONLY read-only tools even when invoked with `--tools=agent`
		const probeEngram = spawnSync(process.platform === "win32" ? "where" : "which", [
			process.platform === "win32" ? "engram.exe" : "engram",
		], { encoding: "utf8", windowsHide: true });
		const realEngram = (probeEngram.stdout || "")
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find((p) => p && !resolve(p).toLowerCase().startsWith(resolve(shim!.shimDir).toLowerCase()));
		if (probeEngram.status === 0 && realEngram) {
			const rpcInput =
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2024-11-05",
						capabilities: {},
						clientInfo: { name: "idu-test", version: "1.0.0" },
					},
				}) +
				"\n" +
				JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
				"\n" +
				JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
				"\n";

			const mcpRes = spawnSync(shim!.shimBin, ["mcp", "--tools=agent"], {
				input: rpcInput,
				env: {
					...process.env,
					IDU_WORKER: "true",
					IDU_WORKER_ENGRAM_WRITE: "false",
					IDU_REAL_ENGRAM_BIN: realEngram,
					IDU_ENGRAM_SHIM_DIR: shim!.shimDir,
				},
				encoding: "utf8",
				timeout: 15_000,
				windowsHide: true,
			});
			assert.equal(mcpRes.status, 0, `Expected shim mcp exit 0, stderr=${mcpRes.stderr}`);
			const listResp = (mcpRes.stdout || "")
				.split(/\r?\n/)
				.map((line) => {
					try {
						return JSON.parse(line) as { id?: number; result?: { tools?: Array<{ name: string }> } };
					} catch {
						return null;
					}
				})
				.find((msg) => msg?.id === 2);
			const exposed = (listResp?.result?.tools ?? []).map((t) => t.name);
			assert.ok(exposed.includes("mem_search"), "read-only mem_search must remain exposed");
			assert.ok(exposed.includes("mem_context"), "read-only mem_context must remain exposed");
			for (const forbidden of ENGRAM_WRITE_TOOLS) {
				assert.equal(
					exposed.includes(forbidden),
					false,
					`write tool ${forbidden} must NOT be exposed through read-only shim`,
				);
			}
		}
	} finally {
		rmSync(tempHome, { recursive: true, force: true });
	}
});

test("OpenCode --standalone debug config applies buildWorkerSpawnEnv OPENCODE_CONFIG_CONTENT when installed", (t) => {
	const checkOc = spawnSync(process.platform === "win32" ? "where" : "which", ["opencode"], {
		encoding: "utf8",
		windowsHide: true,
	});
	if (checkOc.status !== 0) {
		t.skip("opencode CLI not installed on this runner");
		return;
	}
	const tempIdu = mkdtempSync(join(tmpdir(), "idu-oc-int-"));
	// A home of its own that has Engram: whether this computer has it says nothing of the override.
	const home = join(tempIdu, "user");
	mkdirSync(join(home, ".config", "opencode"), { recursive: true });
	writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { engram: { type: "local", command: ["engram", "mcp"] } } }));
	const real = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
	process.env.USERPROFILE = home;
	process.env.HOME = home;
	try {
		const env = buildWorkerSpawnEnv(
			{
				harness: "opencode",
				args: ["run", "--format", "json", "--standalone"],
				env: { IDU_WORKER: "true", IDU_WORKER_ENGRAM_WRITE: "false" },
			},
			process.env,
			undefined,
			tempIdu,
		);
		const ocBin = process.platform === "win32" ? "opencode.cmd" : "opencode";
		const res = spawnSync(ocBin, ["--standalone", "debug", "config"], {
			env,
			encoding: "utf8",
			shell: process.platform === "win32",
			timeout: 20_000,
			windowsHide: true,
		});
		assert.equal(res.status, 0, `opencode --standalone debug config failed: ${res.stderr}`);
		const layers = JSON.parse(res.stdout) as Array<{
			info?: {
				mcp?: { servers?: { engram?: { command?: string[] } } };
				permissions?: Array<{ action?: string; effect?: string }>;
			};
		}>;
		const overrideLayer = layers[layers.length - 1];
		const engramCmd = overrideLayer?.info?.mcp?.servers?.engram?.command ?? [];
		assert.ok(
			engramCmd.some((arg) => arg === `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`),
			`Expected OpenCode override layer to enforce read-only --tools, got ${JSON.stringify(engramCmd)}`,
		);
		const deniedSave = (overrideLayer?.info?.permissions ?? []).some(
			(p) => p.action === "engram_mem_save" && p.effect === "deny",
		);
		assert.equal(deniedSave, true, "Expected OpenCode override layer to deny engram_mem_save");
	} finally {
		for (const [name, value] of Object.entries(real)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(tempIdu, { recursive: true, force: true });
	}
});
