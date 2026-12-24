import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildWorkerArgs } from "../src/cmdline.js";
import { DEFAULT_CONFIG } from "../src/config-defaults.js";
import { buildWorkerSpawnEnv, cleanupFiles } from "../src/runner.js";
import {
	cleanupWorkerCapsule,
	openCodeReadOnlyEnv,
	parseCodexMcpEntries,
	prepareWorkerCapsule,
	sweepStaleCapsules,
} from "../src/worker-capsule.js";
import { ENGRAM_READ_ONLY_TOOLS_CSV } from "../src/worker-memory.js";
import type { IduProfile, RunnerSpec } from "../src/types.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function makeSandbox(): { root: string; homeDir: string; iduHome: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "idu-worker-capsule-test-"));
	const homeDir = join(root, "home");
	const iduHome = join(root, "idu");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	return {
		root,
		homeDir,
		iduHome,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("the isolated Pi copy asks for session headers with Command Code, and only with it", () => {
	const sb = makeSandbox();
	try {
		const providerIn = (runId: string, baseUrl: string): Record<string, unknown> => {
			const capsule = prepareWorkerCapsule({
				harness: "pi",
				runId,
				homeDir: sb.homeDir,
				iduHome: sb.iduHome,
				isolatePiAgentDir: true,
				piAgentProviderConfig: { providerId: "seller", baseUrl, api: "openai-completions", apiKeyEnvVar: "SELLER_KEY", models: [{ id: "m" }] },
			});
			const dir = capsule.envOverrides.PI_CODING_AGENT_DIR;
			assert.ok(dir);
			return JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers.seller;
		};
		assert.deepEqual(providerIn("run-pi-cc", "https://api.commandcode.ai/provider/v1").compat, { sendSessionAffinityHeaders: true });
		assert.equal("compat" in providerIn("run-pi-other", "https://api.commandcode.ai.example.com/v1"), false);
		assert.equal("compat" in providerIn("run-pi-bad", "not a url"), false);
	} finally {
		sb.cleanup();
	}
});

test("Codex stock capsule (S0 and S1): --ignore-user-config, selective -c MCP, strips idu-pi, enforces read-only engram", () => {
	const sb = makeSandbox();
	try {
		mkdirSync(join(sb.homeDir, ".codex"), { recursive: true });
		writeFileSync(
			join(sb.homeDir, ".codex", "config.toml"),
			[
				'[mcp_servers.idu-pi]',
				'command = "node"',
				'args = ["C:\\\\repo\\\\mcp-server.js"]',
				"",
				'[mcp_servers.codegraph]',
				'command = "codegraph"',
				'args = ["serve", "--mcp"]',
				'cwd = "C:\\\\work"',
				"",
				'[mcp_servers.engram]',
				'command = "engram"',
				'args = ["mcp", "--tools=agent"]',
				"",
				'[mcp_servers.playwright]',
				'command = "npx"',
				'args = ["@playwright/mcp"]',
			].join("\n"),
			"utf8",
		);

		const parsed = parseCodexMcpEntries(readFileSync(join(sb.homeDir, ".codex", "config.toml"), "utf8"));
		assert.equal(parsed.codegraph?.command, "codegraph");
		assert.deepEqual(parsed.codegraph?.args, ["serve", "--mcp"]);
		assert.equal(parsed.codegraph?.cwd, "C:\\work");

		// S0: zero MCPs
		const s0 = prepareWorkerCapsule({
			harness: "codex",
			runId: "run-codex-s0",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.equal(s0.manifest.mode, "stock");
		assert.equal(s0.manifest.isolation, "stock_with_residuals");
		assert.ok(s0.manifest.residuals.length > 0);
		assert.deepEqual(s0.manifest.resolvedMcps, []);
		assert.deepEqual(s0.codexMcpOverrides, []);
		assert.equal(s0.envOverrides.IDU_WORKER_STOCK, "1");

		const profile: IduProfile = { harness: "codex", model: "gpt-6.3-astra", permissions: "read-only" };
		const s0Built = buildWorkerArgs(profile, "inspect", [], DEFAULT_CONFIG, {
			stock: true,
			allowEngramWrite: false,
			capsuleCodexMcpOverrides: s0.codexMcpOverrides,
		});
		assert.ok(s0Built.args.includes("--ignore-user-config"));
		assert.equal(s0Built.args.some((arg) => arg.startsWith("mcp_servers.")), false, "S0 injects no MCP");
		assert.ok(s0Built.args.includes('approval_policy="never"'), "read-only Codex keeps approval off");
		assert.ok(s0Built.args.includes('windows.sandbox="mxc"') === (process.platform === "win32"));

		// S1: request codegraph + engram + idu-pi (idu-pi must be stripped!)
		const s1 = prepareWorkerCapsule({
			harness: "codex",
			runId: "run-codex-s1",
			allowedMcps: ["codegraph", "engram", "idu-pi"],
			allowEngramWrite: false,
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.equal(s1.manifest.mode, "stock+mcp");
		assert.deepEqual(s1.manifest.deniedMcps, ["idu-pi"]);
		assert.deepEqual(s1.manifest.resolvedMcps, ["codegraph", "engram"]);
		assert.deepEqual(s1.manifest.missingMcps, []);
		assert.ok(s1.codexMcpOverrides?.some((o) => o === 'mcp_servers.codegraph.command="codegraph"'));
		assert.ok(s1.codexMcpOverrides?.some((o) => o === 'mcp_servers.codegraph.args=["serve","--mcp"]'));
		assert.ok(
			s1.codexMcpOverrides?.some(
				(o) => o === `mcp_servers.engram.args=["mcp","--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}"]`,
			),
		);
		assert.ok(!s1.codexMcpOverrides?.some((o) => o.includes("playwright") || o.includes("idu-pi")));

		const s1Built = buildWorkerArgs(profile, "inspect", [], DEFAULT_CONFIG, {
			stock: true,
			allowEngramWrite: false,
			capsuleCodexMcpOverrides: s1.codexMcpOverrides,
		});
		assert.ok(s1Built.args.includes("--ignore-user-config"));
		assert.ok(s1Built.args.includes('mcp_servers.codegraph.command="codegraph"'));

		// Missing MCP must be reported (fail-closed)
		const missing = prepareWorkerCapsule({
			harness: "codex",
			runId: "run-codex-miss",
			allowedMcps: ["nonexistent-mcp"],
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.deepEqual(missing.manifest.missingMcps, ["nonexistent-mcp"]);
	} finally {
		sb.cleanup();
	}
});

test("Claude stock capsule (S0 and S1): preserves OAuth (never --bare), uses --strict-mcp-config and --disable-slash-commands", () => {
	const sb = makeSandbox();
	try {
		writeFileSync(
			join(sb.homeDir, ".claude.json"),
			JSON.stringify({
				mcpServers: {
					"idu-pi": { command: "node", args: ["mcp-server.js"] },
					codegraph: { command: "codegraph", args: ["serve", "--mcp"] },
					engram: { command: "engram", args: ["mcp", "--tools=agent"] },
					playwright: { command: "npx", args: ["@playwright/mcp"] },
				},
			}),
			"utf8",
		);

		const s0 = prepareWorkerCapsule({
			harness: "claude",
			runId: "run-claude-s0",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.equal(s0.manifest.isolation, "stock_with_residuals");
		assert.ok(s0.manifest.residuals.length > 0);
		assert.equal(s0.mcpConfigPath, undefined);

		const profile: IduProfile = { harness: "claude", model: "claude-sonnet", permissions: "read-only" };
		const s0Built = buildWorkerArgs(profile, "review", [], DEFAULT_CONFIG, {
			stock: true,
			allowEngramWrite: false,
		});
		assert.ok(s0Built.args.includes("--strict-mcp-config"));
		assert.ok(s0Built.args.includes("--disable-slash-commands"));
		assert.ok(!s0Built.args.includes("--bare"));
		assert.ok(!s0Built.args.includes("--mcp-config"));

		const s1 = prepareWorkerCapsule({
			harness: "claude",
			runId: "run-claude-s1",
			allowedMcps: ["codegraph", "engram", "idu-pi"],
			allowEngramWrite: false,
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.equal(s1.manifest.mode, "stock+mcp");
		assert.deepEqual(s1.manifest.deniedMcps, ["idu-pi"]);
		assert.deepEqual(s1.manifest.resolvedMcps, ["codegraph", "engram"]);
		assert.ok(s1.mcpConfigPath && existsSync(s1.mcpConfigPath));
		const written = JSON.parse(readFileSync(s1.mcpConfigPath!, "utf8"));
		assert.deepEqual(Object.keys(written.mcpServers).sort(), ["codegraph", "engram"]);
		assert.deepEqual(written.mcpServers.engram.args, ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`]);

		const s1Built = buildWorkerArgs(profile, "review", [], DEFAULT_CONFIG, {
			stock: true,
			allowEngramWrite: false,
			capsuleMcpConfigPath: s1.mcpConfigPath,
		});
		assert.ok(s1Built.args.includes("--strict-mcp-config"));
		assert.ok(s1Built.args.includes("--mcp-config"));
		assert.ok(s1Built.args.includes(s1.mcpConfigPath!));
	} finally {
		sb.cleanup();
	}
});

test("A resumed session keeps the isolation of a new one, in S0 and in S1", () => {
	const sb = makeSandbox();
	try {
		const servers = { "idu-pi": { command: "node", args: ["mcp-server.js"] }, codegraph: { command: "codegraph", args: ["serve", "--mcp"] } };
		mkdirSync(join(sb.homeDir, ".codex"), { recursive: true });
		writeFileSync(join(sb.homeDir, ".codex", "config.toml"), '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n');
		writeFileSync(join(sb.homeDir, ".claude.json"), JSON.stringify({ mcpServers: servers }));
		mkdirSync(join(sb.homeDir, ".pi", "agent"), { recursive: true });
		writeFileSync(join(sb.homeDir, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: servers }));
		const sessionId = "123e4567-e89b-42d3-a456-426614174000";
		const isolates = (arg: string): boolean => /^--(ignore-user-config|strict-mcp-config|disable-slash-commands|mcp-config|safe-mode|no-)/.test(arg) || arg.startsWith("mcp_servers.");
		for (const harness of ["codex", "claude", "pi", "commandcode"]) {
			for (const allowedMcps of [[], ["codegraph", "idu-pi"]]) {
				const built = [false, true].map((isResumed) => {
					const capsule = prepareWorkerCapsule({ harness, runId: ["run", harness, allowedMcps.length, isResumed].join("-"), allowedMcps, homeDir: sb.homeDir, iduHome: sb.iduHome });
					assert.equal(capsule.manifest.resolvedMcps.includes("idu-pi"), false, harness + ": no orchestrator inside an agent");
					const { args } = buildWorkerArgs({ harness, model: "m", permissions: "read-only" }, "go on", [], DEFAULT_CONFIG, { sessionId, isResumed, stock: true, allowEngramWrite: false, homeDir: sb.homeDir, capsuleCodexMcpOverrides: capsule.codexMcpOverrides, capsuleMcpConfigPath: capsule.mcpConfigPath });
					return args.filter(isolates);
				});
				assert.ok(built[0]!.length > 0, harness + ": isolated when new");
				assert.deepEqual(built[1], built[0], harness + ": the same when resumed");
			}
		}
	} finally {
		sb.cleanup();
	}
});

test("Pi and Gentle Shell capsule with adapter: S0 passes --no-mcp, S1 passes -e <adapter> and --mcp-config", () => {
	const sb = makeSandbox();
	try {
		mkdirSync(join(sb.homeDir, ".pi", "agent"), { recursive: true });
		writeFileSync(
			join(sb.homeDir, ".pi", "agent", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"idu-pi": { command: "node", args: ["mcp-server.js"] },
					codegraph: { command: "codegraph", args: ["serve", "--mcp"] },
					playwright: { command: "npx", args: ["@playwright/mcp"] },
				},
			}),
			"utf8",
		);
		const adapterPath = join(sb.homeDir, ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter", "index.ts");
		mkdirSync(dirname(adapterPath), { recursive: true });
		writeFileSync(adapterPath, "// fake pi-mcp-adapter entry\n", "utf8");

		const profile: IduProfile = { harness: "pi", model: "deepseek-v4-flash", permissions: "read-only" };

		const s0 = prepareWorkerCapsule({
			harness: "pi",
			runId: "run-pi-s0",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.equal(s0.manifest.isolation, "certified");
		assert.deepEqual(s0.manifest.residuals, []);
		assert.equal(s0.envOverrides.GENTLE_PI_NO_SKILL_REGISTRY, "1");
		assert.equal(s0.envOverrides.GENTLE_SHELL_NO_AUTO_SETUP, "1");
		assert.equal(s0.envOverrides.PI_MCP_CONFIG_MODE, "exclusive");
		const s0Built = buildWorkerArgs(profile, "scan", [], DEFAULT_CONFIG, {
			stock: true,
			allowEngramWrite: false,
			homeDir: sb.homeDir,
		});
		assert.ok(s0Built.args.includes("--no-extensions"));
		assert.ok(s0Built.args.includes("--no-skills"));
		assert.ok(s0Built.args.includes("--no-context-files"));
		assert.ok(s0Built.args.includes("--no-mcp"));
		assert.ok(!s0Built.args.includes("--mcp-config"));
		assert.ok(!s0Built.args.includes("-e"));

		const s1 = prepareWorkerCapsule({
			harness: "gentle-shell",
			runId: "run-gs-s1",
			allowedMcps: ["codegraph"],
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.ok(s1.mcpConfigPath && existsSync(s1.mcpConfigPath));
		const written = JSON.parse(readFileSync(s1.mcpConfigPath!, "utf8"));
		assert.deepEqual(Object.keys(written.mcpServers), ["codegraph"]);

		const gsProfile: IduProfile = { harness: "gentle-shell", model: "glm5.3-flash", permissions: "read-only" };
		const s1Built = buildWorkerArgs(gsProfile, "scan", [], DEFAULT_CONFIG, {
			stock: true,
			allowEngramWrite: false,
			homeDir: sb.homeDir,
			capsuleMcpConfigPath: s1.mcpConfigPath,
		});
		assert.ok(s1Built.args.includes("--no-extensions"));
		assert.ok(s1Built.args.includes("--no-skills"));
		assert.ok(s1Built.args.includes("--no-context-files"));
		const extIdx = s1Built.args.indexOf("-e");
		assert.ok(extIdx !== -1 && s1Built.args[extIdx + 1] === adapterPath, "adapter must load explicitly");
		assert.ok(s1Built.args.includes("--mcp-config"));
		assert.ok(s1Built.args.includes(s1.mcpConfigPath!));
		assert.ok(!s1Built.args.includes("--no-mcp"));

		// Non-stock branch (readOnlyEngramMcpPath): same rule when the adapter is installed.
		const nonStock = buildWorkerArgs(profile, "scan", [], DEFAULT_CONFIG, {
			homeDir: sb.homeDir,
			readOnlyEngramMcpPath: s1.mcpConfigPath,
		});
		const nonStockIdx = nonStock.args.indexOf("-e");
		assert.ok(nonStockIdx !== -1 && nonStock.args[nonStockIdx + 1] === adapterPath);
		assert.ok(nonStock.args.includes("--mcp-config"));
		assert.ok(nonStock.args.includes(s1.mcpConfigPath!));
		assert.ok(!nonStock.args.includes("--no-mcp"));
	} finally {
		sb.cleanup();
	}
});

test("Pi and Gentle Shell capsule without adapter: passes --no-mcp and never --mcp-config, and notes it", () => {
	const sb = makeSandbox();
	try {
		mkdirSync(join(sb.homeDir, ".pi", "agent"), { recursive: true });
		writeFileSync(
			join(sb.homeDir, ".pi", "agent", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					codegraph: { command: "codegraph", args: ["serve", "--mcp"] },
				},
			}),
			"utf8",
		);

		for (const harness of ["pi", "gentle-shell"] as const) {
			const s1 = prepareWorkerCapsule({
				harness,
				runId: `run-${harness}-no-adapter-s1`,
				allowedMcps: ["codegraph"],
				homeDir: sb.homeDir,
				iduHome: sb.iduHome,
			});
			assert.ok(s1.mcpConfigPath && existsSync(s1.mcpConfigPath));
			assert.deepEqual(s1.manifest.resolvedMcps, ["codegraph"]);
			assert.ok(
				s1.manifest.residuals.some((r) => r.includes("pi-mcp-adapter is not installed")),
				"a short note records that the capsule MCPs were not handed over",
			);

			const profile: IduProfile = { harness, model: "deepseek-v4-flash", permissions: "read-only" };
			const built = buildWorkerArgs(profile, "scan", [], DEFAULT_CONFIG, {
				stock: true,
				allowEngramWrite: false,
				homeDir: sb.homeDir,
				capsuleMcpConfigPath: s1.mcpConfigPath,
			});
			assert.ok(built.args.includes("--no-mcp"), `${harness} must start without MCP`);
			assert.ok(!built.args.includes("--mcp-config"), `${harness} must never pass --mcp-config without adapter`);
			assert.ok(!built.args.includes("-e"), `${harness} must not pass a missing adapter`);

			// No config at all: always --no-mcp, whether or not an adapter exists.
			const s0Built = buildWorkerArgs(profile, "scan", [], DEFAULT_CONFIG, {
				stock: true,
				allowEngramWrite: false,
				homeDir: sb.homeDir,
			});
			assert.ok(s0Built.args.includes("--no-mcp"));
			assert.ok(!s0Built.args.includes("--mcp-config"));
			assert.ok(!s0Built.args.includes("-e"));

			// Non-stock branch without adapter: same rule, never --mcp-config.
			const nonStock = buildWorkerArgs(profile, "scan", [], DEFAULT_CONFIG, {
				homeDir: sb.homeDir,
				readOnlyEngramMcpPath: s1.mcpConfigPath,
			});
			assert.ok(nonStock.args.includes("--no-mcp"));
			assert.ok(!nonStock.args.includes("--mcp-config"));
			assert.ok(!nonStock.args.includes("-e"));
		}
	} finally {
		sb.cleanup();
	}
});

test("OpenCode stock capsule: isolates config/plugins/MCPs, preserves real OPENCODE_DB (zero credential copy), blocks Engram MCP leak in runner", () => {
	const sb = makeSandbox();
	try {
		const ocCfgDir = join(sb.homeDir, ".config", "opencode");
		mkdirSync(ocCfgDir, { recursive: true });
		writeFileSync(
			join(ocCfgDir, "opencode.jsonc"),
			[
				"// user global config with comments",
				"{",
				'  "default_agent": "gentle-orchestrator",',
				'  "plugin": ["engram-plugin"],',
				'  "provider": { "nan": { "name": "NaN" } },',
				'  "mcp": {',
				'    "servers": {',
				'      "idu-pi": { "type": "local", "command": ["node", "mcp-server.js"] },',
				'      "engram": { "type": "local", "command": ["engram", "mcp", "--tools=agent"] },',
				'      "codegraph": { "type": "local", "command": ["codegraph", "serve", "--mcp"], "disabled": true },',
				'      "playwright": { "type": "local", "command": ["npx", "@playwright/mcp"] }',
				"    }",
				"  },",
				"}",
			].join("\n"),
			"utf8",
		);

		// S0: 0 MCPs
		const s0 = prepareWorkerCapsule({
			harness: "opencode",
			runId: "run-oc-s0",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.equal(s0.manifest.isolation, "certified");
		assert.deepEqual(s0.manifest.residuals, []);
		assert.ok(s0.capsuleDir && s0.mcpConfigPath && existsSync(s0.mcpConfigPath));
		const s0Cfg = JSON.parse(readFileSync(s0.mcpConfigPath!, "utf8"));
		assert.deepEqual(s0Cfg.provider, { nan: { name: "NaN" } });
		assert.equal(s0Cfg.plugin, undefined);
		assert.equal(s0Cfg.default_agent, undefined);
		assert.equal(s0Cfg.mcp, undefined);
		assert.equal(s0.envOverrides.OPENCODE_DB, join(sb.homeDir, ".local", "share", "opencode", "opencode.db"));
		assert.equal(s0.envOverrides.XDG_DATA_HOME, join(sb.homeDir, ".local", "share"));
		assert.equal(s0.envOverrides.OPENCODE_CONFIG, s0.mcpConfigPath);
		assert.notEqual(s0.envOverrides.HOME, sb.homeDir);

		const profile: IduProfile = { harness: "opencode", provider: "opencode-go", model: "deepseek-v4.1-flash", permissions: "workspace" };
		const s0Built = buildWorkerArgs(profile, "implement", [], DEFAULT_CONFIG, {
			stock: true,
			allowEngramWrite: false,
		});
		assert.ok(s0Built.args.includes("--standalone"));
		const agentIdx = s0Built.args.indexOf("--agent");
		assert.ok(agentIdx !== -1 && s0Built.args[agentIdx + 1] === "build");

		// Runner must NOT re-inject global Engram MCP into OPENCODE_CONFIG_CONTENT under S0!
		const spawnEnvS0 = buildWorkerSpawnEnv(
			{
				harness: "opencode",
				args: s0Built.args,
				env: {
					...s0.envOverrides,
					IDU_WORKER: "true",
					IDU_WORKER_ENGRAM_WRITE: "false",
				},
			},
			{},
			sb.homeDir,
			sb.iduHome,
		);
		const ocContentS0 = JSON.parse(spawnEnvS0.OPENCODE_CONFIG_CONTENT || "{}");
		assert.equal(ocContentS0.mcp, undefined, "S0 stock capsule must not re-inject global engram MCP");
		assert.equal(ocContentS0.tools?.engram_mem_save, false, "write denial still applies as defense-in-depth");

		// S1: selective codegraph + engram (idu-pi stripped, codegraph enabled, engram read-only)
		const s1 = prepareWorkerCapsule({
			harness: "opencode",
			runId: "run-oc-s1",
			allowedMcps: ["codegraph", "engram", "idu-pi"],
			allowEngramWrite: false,
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.deepEqual(s1.manifest.deniedMcps, ["idu-pi"]);
		assert.deepEqual(s1.manifest.resolvedMcps, ["codegraph", "engram"]);
		const s1Cfg = JSON.parse(readFileSync(s1.mcpConfigPath!, "utf8"));
		assert.deepEqual(Object.keys(s1Cfg.mcp.servers).sort(), ["codegraph", "engram"]);
		assert.equal(s1Cfg.mcp.servers.codegraph.disabled, undefined);
		assert.equal(s1Cfg.mcp.servers.codegraph.enabled, true);
		assert.deepEqual(s1Cfg.mcp.servers.engram.command, ["engram", "mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`]);
	} finally {
		sb.cleanup();
	}
});

test("OpenCode read-only capsule denies writing and overrides the user's permission; writing keeps it", () => {
	const sb = makeSandbox();
	try {
		const ocCfgDir = join(sb.homeDir, ".config", "opencode");
		mkdirSync(ocCfgDir, { recursive: true });
		const userPermission = { "*": "allow", edit: "allow", bash: "allow" };
		const userMcps = {
			servers: {
				codegraph: { type: "local", command: ["codegraph", "serve", "--mcp"] },
				engram: { type: "local", command: ["engram", "mcp", "--tools=agent"] },
			},
		};
		writeFileSync(join(ocCfgDir, "opencode.json"), JSON.stringify({ permission: userPermission, provider: { nan: { name: "NaN" } }, mcp: userMcps }), "utf8");

		const writing = prepareWorkerCapsule({ harness: "opencode", runId: "run-oc-writing", homeDir: sb.homeDir, iduHome: sb.iduHome });
		const writingCfg = JSON.parse(readFileSync(writing.mcpConfigPath!, "utf8"));
		assert.deepEqual(writingCfg.permission, userPermission, "the writing profile keeps the user's permission");
		assert.equal(writing.envOverrides.OPENCODE_DISABLE_PROJECT_CONFIG, undefined);
		assert.equal(writing.envOverrides.OPENCODE_CONFIG_CONTENT, undefined);

		const readOnly = prepareWorkerCapsule({
			harness: "opencode",
			runId: "run-oc-readonly",
			allowedMcps: ["codegraph", "engram"],
			allowEngramWrite: false,
			readOnly: true,
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		const cfg = JSON.parse(readFileSync(readOnly.mcpConfigPath!, "utf8"));
		for (const tool of ["*", "edit", "write", "patch", "apply_patch", "multiedit", "bash", "shell", "execute", "subagent", "task", "webfetch", "websearch", "skill", "question"]) {
			assert.equal(cfg.permission[tool], "deny", `${tool} must be denied`);
		}
		for (const tool of ["read", "grep", "glob", "list"]) assert.equal(cfg.permission[tool], "allow", `${tool} must be allowed`);
		assert.equal(cfg.permission["codegraph_*"], "allow");
		assert.equal(cfg.permission["engram_*"], "allow");
		assert.equal(cfg.permission.engram_mem_save, "deny");
		const keys = Object.keys(cfg.permission);
		assert.ok(keys.indexOf("engram_*") < keys.indexOf("engram_mem_save"), "Engram writes are denied after the server allow");
		assert.deepEqual(cfg.agent.build.permission, cfg.permission);
		assert.equal(readOnly.envOverrides.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
		const content = JSON.parse(readOnly.envOverrides.OPENCODE_CONFIG_CONTENT);
		assert.deepEqual(content.permission, cfg.permission);
		assert.deepEqual(content.agent.build.permission, cfg.permission);

		const spawnEnv = buildWorkerSpawnEnv(
			{ harness: "opencode", args: ["run", "--standalone"], env: { ...readOnly.envOverrides, IDU_WORKER: "true", IDU_WORKER_ENGRAM_WRITE: "false" } },
			{},
			sb.homeDir,
			sb.iduHome,
		);
		const merged = JSON.parse(spawnEnv.OPENCODE_CONFIG_CONTENT || "{}");
		assert.equal(merged.permission["*"], "deny");
		assert.equal(merged.tools.engram_mem_save, false);

		// Without a capsule it is held the same way, and only Engram stays open among the user's servers.
		const bare = JSON.parse(openCodeReadOnlyEnv(["engram"], false).OPENCODE_CONFIG_CONTENT!);
		assert.deepEqual([bare.permission["*"], bare.permission.edit, bare.permission.shell, bare.permission["codegraph_*"]], ["deny", "deny", "deny", undefined]);
		assert.deepEqual([bare.permission["engram_*"], bare.permission.engram_mem_save], ["allow", "deny"]);
		assert.equal(JSON.parse(openCodeReadOnlyEnv(["engram"], true).OPENCODE_CONFIG_CONTENT!).permission.engram_mem_save, undefined);
	} finally {
		sb.cleanup();
	}
});

test("OpenCode write capsule denies direct shell process-kill commands after the user's rules without changing them", () => {
	const sb = makeSandbox();
	try {
		const ocCfgDir = join(sb.homeDir, ".config", "opencode");
		mkdirSync(ocCfgDir, { recursive: true });
		const userRules = [
			{ action: "shell", resource: "git status *", effect: "allow" },
			{ action: "shell", resource: "*", effect: "allow" },
		];
		const userPermission = { "*": "allow", bash: "allow" };
		writeFileSync(
			join(ocCfgDir, "opencode.json"),
			JSON.stringify({ permission: userPermission, permissions: userRules, provider: { nan: { name: "NaN" } } }),
			"utf8",
		);
		const writing = prepareWorkerCapsule({ harness: "opencode", runId: "run-oc-kill-rules", homeDir: sb.homeDir, iduHome: sb.iduHome });
		const cfg = JSON.parse(readFileSync(writing.mcpConfigPath!, "utf8"));
		assert.deepEqual(cfg.permission, userPermission, "the legacy permission object is untouched");
		assert.deepEqual(cfg.permissions.slice(0, 2), userRules, "the user's rules stay first");
		const resources = cfg.permissions.slice(2).map((rule: { resource: string; effect: string; action: string }) => [rule.action, rule.resource, rule.effect]);
		for (const resource of ["taskkill*", "stop-process*", "pkill*", "killall*", "tskill*", "wmic*delete*", "wmic*terminate*"]) {
			assert.ok(resources.some((rule: string[]) => rule[0] === "shell" && rule[1] === resource && rule[2] === "deny"), `${resource} must be denied`);
		}
		// A command that only mentions one of them, or the shell's own `kill $!`, is not what is denied.
		const matches = (command: string) => resources.some(([, resource]: string[]) => new RegExp(`^${resource!.replace(/\*/g, ".*")}$`).test(command));
		for (const command of ["grep -rn taskkill src", "git commit -m \"no taskkill\"", "kill $!", "kill %1"]) assert.equal(matches(command), false, command);
		assert.equal(matches("taskkill //PID 49328 //T //F"), true);
		const fresh = prepareWorkerCapsule({ harness: "opencode", runId: "run-oc-kill-rules-2", homeDir: join(sb.homeDir, "nobody"), iduHome: sb.iduHome });
		const freshCfg = JSON.parse(readFileSync(fresh.mcpConfigPath!, "utf8"));
		assert.ok(Array.isArray(freshCfg.permissions) && freshCfg.permissions.length > 0);
	} finally {
		sb.cleanup();
	}
});

test("CommandCode reports partial isolation (fail-closed on S1) and unsupported harnesses fail-closed", () => {
	const sb = makeSandbox();
	try {
		const cmdcS0 = prepareWorkerCapsule({
			harness: "cmdc",
			runId: "run-cmdc-s0",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.equal(cmdcS0.manifest.isolation, "partial");
		assert.equal(cmdcS0.manifest.missingMcps.length, 0);
		const cmdcBuilt = buildWorkerArgs(
			{ harness: "commandcode", model: "deepseek-v4.1-flash", permissions: "read-only" },
			"inspect",
			[],
			DEFAULT_CONFIG,
			{ stock: true },
		);
		assert.ok(cmdcBuilt.args.includes("--no-skills"));
		assert.ok(cmdcBuilt.args.includes("--no-plugins"));
		assert.ok(cmdcBuilt.args.includes("--safe-mode"));

		const cmdcS1 = prepareWorkerCapsule({
			harness: "commandcode",
			runId: "run-cmdc-s1",
			allowedMcps: ["codegraph"],
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.deepEqual(cmdcS1.manifest.missingMcps, ["codegraph"]);

		for (const harness of ["qwen", "mcode", "kimi", "antigravity"] as const) {
			const res = prepareWorkerCapsule({
				harness,
				runId: `run-${harness}`,
				homeDir: sb.homeDir,
				iduHome: sb.iduHome,
			});
			assert.equal(res.manifest.isolation, "stock_with_residuals", `${harness} now supports stock capsule`);
			assert.ok(res.capsuleDir && existsSync(res.capsuleDir));
		}

		// Verify S1 selective MCPs + forced read-only engram + extraMcps for antigravity, mcode, kimi, and qwen
		mkdirSync(join(sb.homeDir, ".gemini", "antigravity"), { recursive: true });
		writeFileSync(join(sb.homeDir, ".gemini", "antigravity-unified-session"), "u");
		writeFileSync(
			join(sb.homeDir, ".gemini", "antigravity", "mcp_config.json"),
			JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["serve"] }, engram: { command: "engram", args: ["mcp", "--tools=agent"] } } }),
		);
		const agyS1 = prepareWorkerCapsule({
			harness: "antigravity",
			runId: "run-agy-s1",
			allowedMcps: ["codegraph", "engram"],
			allowEngramWrite: false,
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.deepEqual(agyS1.manifest.resolvedMcps, ["codegraph", "engram"]);
		assert.ok(agyS1.capsuleAgyGeminiDir && existsSync(join(agyS1.capsuleAgyGeminiDir, "antigravity-unified-session")));
		const agyCfg = JSON.parse(readFileSync(agyS1.mcpConfigPath!, "utf8"));
		assert.deepEqual(agyCfg.mcpServers.engram.args, ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`]);
		const agyBuilt = buildWorkerArgs(
			{ harness: "antigravity", model: "gemini-helium-high", permissions: "read-only" },
			"verifica",
			[],
			DEFAULT_CONFIG,
			{ stock: true, workingDir: sb.root, capsuleMcpConfigPath: agyS1.mcpConfigPath, capsuleAgyGeminiDir: agyS1.capsuleAgyGeminiDir },
		);
		assert.equal(agyBuilt.command, process.execPath);
		assert.match(agyBuilt.args[0]!, /agy-acp-bridge\.js$/);
		assert.ok(agyBuilt.args.includes("--worker"));
		assert.ok(agyBuilt.args.includes("plan"));
		assert.ok(agyBuilt.args.includes(agyS1.mcpConfigPath!));

		mkdirSync(join(sb.homeDir, ".minimax", "auth"), { recursive: true });
		writeFileSync(join(sb.homeDir, ".minimax", "mcp.json"), JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["serve"] } } }));
		const mcodeS1 = prepareWorkerCapsule({ harness: "mcode", runId: "run-mcode-s1", allowedMcps: ["codegraph"], homeDir: sb.homeDir, iduHome: sb.iduHome });
		assert.equal(mcodeS1.manifest.isolation, "stock_with_residuals");
		assert.ok(mcodeS1.envOverrides.MINIMAX_DATA_DIR && mcodeS1.capsuleConfigPath && existsSync(mcodeS1.capsuleConfigPath));
		const mcodeBuilt = buildWorkerArgs({ harness: "mcode", model: "m2.5", permissions: "read-only" }, "hola", [], DEFAULT_CONFIG, { stock: true, capsuleConfigPath: mcodeS1.capsuleConfigPath });
		assert.ok(mcodeBuilt.args.includes("--config") && mcodeBuilt.args.includes(mcodeS1.capsuleConfigPath!));

		mkdirSync(join(sb.homeDir, ".kimi-code", "credentials"), { recursive: true });
		writeFileSync(join(sb.homeDir, ".kimi-code", "mcp.json"), JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["serve"] } } }));
		const kimiS1 = prepareWorkerCapsule({ harness: "kimi", runId: "run-kimi-s1", allowedMcps: ["codegraph"], homeDir: sb.homeDir, iduHome: sb.iduHome });
		assert.equal(kimiS1.manifest.isolation, "stock_with_residuals");
		assert.ok(kimiS1.envOverrides.KIMI_CODE_HOME && kimiS1.capsuleSkillsDir);
		const kimiBuilt = buildWorkerArgs({ harness: "kimi", model: "kimi-k2.5", permissions: "read-only" }, "hola", [], DEFAULT_CONFIG, { stock: true, capsuleSkillsDir: kimiS1.capsuleSkillsDir });
		assert.ok(kimiBuilt.args.includes("--skills-dir") && kimiBuilt.args.includes(kimiS1.capsuleSkillsDir!));

		mkdirSync(join(sb.homeDir, ".qwen"), { recursive: true });
		writeFileSync(join(sb.homeDir, ".qwen", "settings.json"), JSON.stringify({ mcpServers: { codegraph: { command: "codegraph", args: ["serve"] } } }));
		const qwenS1 = prepareWorkerCapsule({ harness: "qwen", runId: "run-qwen-s1", allowedMcps: ["codegraph"], homeDir: sb.homeDir, iduHome: sb.iduHome });
		assert.equal(qwenS1.manifest.isolation, "stock_with_residuals");
		assert.deepEqual(qwenS1.capsuleAllowedMcps, ["codegraph"]);
		const qwenBuilt = buildWorkerArgs({ harness: "qwen", model: "coder-model", permissions: "read-only" }, "hola", [], DEFAULT_CONFIG, { stock: true, capsuleAllowedMcps: qwenS1.capsuleAllowedMcps });
		assert.deepEqual(qwenBuilt.args.slice(0, 2), ["-p", "hola"]);
		assert.ok(qwenBuilt.args.includes("--extensions") && qwenBuilt.args.includes("__none__"));
		assert.ok(qwenBuilt.args.includes("--allowed-mcp-server-names") && qwenBuilt.args.includes("codegraph"));

		// Verify host gh & git config are preserved when HOME/XDG_CONFIG_HOME are isolated
		writeFileSync(join(sb.homeDir, ".gitconfig"), "[user]\n\tname = Test\n", "utf8");
		const ghDir = process.platform === "win32" ? join(sb.homeDir, "AppData", "Roaming", "GitHub CLI") : join(sb.homeDir, ".config", "gh");
		mkdirSync(ghDir, { recursive: true });
		const savedGit = [process.env.GIT_CONFIG_GLOBAL, process.env.GH_CONFIG_DIR, process.env.GIT_TERMINAL_PROMPT];
		delete process.env.GIT_CONFIG_GLOBAL;
		delete process.env.GH_CONFIG_DIR;
		delete process.env.GIT_TERMINAL_PROMPT;
		try {
			const ocWithGitGh = prepareWorkerCapsule({ harness: "opencode", runId: "run-oc-git-gh", homeDir: sb.homeDir, iduHome: sb.iduHome });
			assert.equal(ocWithGitGh.envOverrides.GIT_CONFIG_GLOBAL, join(sb.homeDir, ".gitconfig"));
			assert.equal(ocWithGitGh.envOverrides.GH_CONFIG_DIR, ghDir);
			assert.equal(ocWithGitGh.envOverrides.GIT_TERMINAL_PROMPT, "0");
		} finally {
			if (savedGit[0] !== undefined) process.env.GIT_CONFIG_GLOBAL = savedGit[0];
			if (savedGit[1] !== undefined) process.env.GH_CONFIG_DIR = savedGit[1];
			if (savedGit[2] !== undefined) process.env.GIT_TERMINAL_PROMPT = savedGit[2];
		}

		const unknown = prepareWorkerCapsule({
			harness: "unknown-harness",
			runId: "run-unknown",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.equal(unknown.manifest.isolation, "unsupported", "unknown harness must fail-closed");
	} finally {
		sb.cleanup();
	}
});

test("cleanupWorkerCapsule and runner cleanupFiles remove ephemeral capsules safely and reject path traversal", () => {
	const sb = makeSandbox();
	const prevIduHome = process.env.IDU_HOME;
	process.env.IDU_HOME = sb.iduHome;
	try {
		const oc = prepareWorkerCapsule({
			harness: "opencode",
			runId: "run-clean-1",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.ok(oc.capsuleDir && existsSync(oc.capsuleDir));

		// Path traversal outside <iduHome>/runtime/capsules must be refused
		const outsideDir = join(sb.root, "important-data");
		mkdirSync(outsideDir, { recursive: true });
		assert.equal(cleanupWorkerCapsule(outsideDir, sb.iduHome), false);
		assert.ok(existsSync(outsideDir), "must never delete directories outside runtime/capsules");

		// Runner cleanupFiles removes the legitimate capsuleDir
		const spec: RunnerSpec = {
			runId: "run-clean-1",
			sessionId: "ses-1",
			harness: "opencode",
			command: "opencode",
			args: [],
			workingDir: sb.root,
			env: {},
			logPath: join(sb.root, "run.log"),
			sessionPath: join(sb.root, "run.json"),
			pidPath: join(sb.root, "run.pid"),
			capsuleDir: oc.capsuleDir,
		};
		cleanupFiles(spec);
		assert.ok(!existsSync(oc.capsuleDir!), "cleanupFiles must remove ephemeral capsuleDir");
	} finally {
		if (prevIduHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevIduHome;
		sb.cleanup();
	}
});

test("Concurrent stock capsules stay isolated and sweepStaleCapsules never touches active runs", () => {
	const sb = makeSandbox();
	try {
		const c1 = prepareWorkerCapsule({
			harness: "opencode",
			runId: "run-conc-1",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		const c2 = prepareWorkerCapsule({
			harness: "opencode",
			runId: "run-conc-2",
			homeDir: sb.homeDir,
			iduHome: sb.iduHome,
		});
		assert.ok(c1.capsuleDir && c2.capsuleDir && c1.capsuleDir !== c2.capsuleDir);
		assert.equal(c1.envOverrides.OPENCODE_DB, c2.envOverrides.OPENCODE_DB, "both share real OPENCODE_DB read-only without copying");

		// Mark run-conc-1 as having an active runner PID; run-conc-2 has no PID file
		writeFileSync(join(sb.iduHome, "runtime", "run-conc-1.runner.pid"), "99999", "utf8");
		const futureMs = Date.now() + 48 * 60 * 60 * 1000;
		const swept = sweepStaleCapsules(sb.iduHome, futureMs);
		assert.equal(swept, 1);
		assert.ok(existsSync(c1.capsuleDir!), "active run capsule must not be swept");
		assert.ok(!existsSync(c2.capsuleDir!), "abandoned old capsule must be swept");
	} finally {
		sb.cleanup();
	}
});

test("CLI regression (T02b): idu-pi delegate --help / -h variants print usage and never spawn a worker", () => {
	const sb = makeSandbox();
	try {
		const cliEntry = join(REPO_ROOT, "dist", "src", "cli.js");
		const variants: string[][] = [
			["delegate", "--help"],
			["delegate", "-h"],
			["delegate", "--profile", "work-3", "--help"],
			["delegate", "--stock", "--help"],
			["delegate", "--mcp", "codegraph", "-h"],
		];
		for (const argv of variants) {
			const res = spawnSync(process.execPath, [cliEntry, ...argv], {
				encoding: "utf8",
				env: { ...process.env, IDU_HOME: sb.iduHome },
				timeout: 10_000,
				windowsHide: true,
			});
			assert.equal(res.status, 0, `${argv.join(" ")}: expected exit 0, got ${res.status}: ${res.stderr}`);
			assert.match(res.stdout, /--stock/);
			assert.match(res.stdout, /--mcp/);
			assert.doesNotMatch(res.stdout, /Delegating task to profile:/);
		}
		const sessionsDir = join(sb.iduHome, "sessions");
		const logsDir = join(sb.iduHome, "logs");
		const sessionFiles = existsSync(sessionsDir) ? readdirSync(sessionsDir) : [];
		const logFiles = existsSync(logsDir) ? readdirSync(logsDir) : [];
		assert.deepEqual(sessionFiles, [], "must not create any session record");
		assert.deepEqual(logFiles, [], "must not create any worker log");
	} finally {
		sb.cleanup();
	}
});
