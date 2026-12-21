import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	codexCleanLaunch,
	kimiCleanLaunch,
	mcodeCleanLaunch,
	opencodeCleanConfig,
	qwenCleanLaunch,
} from "../src/poda/terminal/clean-clis.js";
import { writeIduDoMcpConfig } from "../src/poda/terminal/orchestrator.js";
import { PODA_PARENT_ENV, parentEnvNote, restoreParentEnv } from "../src/poda/terminal/parent-env.js";

test("PODA parent env: idu_do puts back what the clean orchestrator changed, and only that", () => {
	const parent: NodeJS.ProcessEnv = { PATH: "/bin", OPENCODE_CONFIG: "C:/mine.json", IDU_HOME: "/idu" };
	const note = parentEnvNote(["XDG_CONFIG_HOME", "OPENCODE_DISABLE_PROJECT_CONFIG"], "opencode", parent);
	// What the MCP server of the clean OpenCode sees: the private configuration, without the user's OpenCode variables.
	const child: NodeJS.ProcessEnv = { PATH: "/bin", IDU_HOME: "/idu", XDG_CONFIG_HOME: "/tmp/poda-opencode-x/config", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_SET_BY_THE_CLI: "1", PODA_DO_CWD: "E:/p", [PODA_PARENT_ENV]: note };
	assert.equal(restoreParentEnv(child), true);
	assert.deepEqual(child, { PATH: "/bin", IDU_HOME: "/idu", OPENCODE_CONFIG: "C:/mine.json", PODA_DO_CWD: "E:/p" });
	assert.equal(restoreParentEnv({ A: "1" }), false, "outside PODA there is nothing to put back");
	assert.throws(() => parentEnvNote(["PATH"], null, parent), /PATH/, "PODA writes down only what it changes itself");
});

test("PODA parent env: a broken or foreign note changes nothing at all", () => {
	const before: NodeJS.ProcessEnv = { PATH: "/bin", XDG_CONFIG_HOME: "/x", OPENCODE_A: "1", PODA_DO_CWD: "E:/p", IDU_HOME: "/idu" };
	const notes = [
		"{not json",
		JSON.stringify([]),
		JSON.stringify({ values: [], family: "opencode" }),
		JSON.stringify({ values: { NODE_OPTIONS: "--require evil.js" }, family: null }),
		JSON.stringify({ values: { PATH: "/evil" }, family: "opencode" }),
		JSON.stringify({ values: { PODA_DO_CWD: null, IDU_WORKER: "true" }, family: null }),
		JSON.stringify({ values: { XDG_CONFIG_HOME: null, OPENCODE_A: 5 }, family: "opencode" }),
		JSON.stringify({ values: { XDG_CONFIG_HOME: null }, family: "^.*$" }),
		JSON.stringify({ values: { XDG_CONFIG_HOME: "a\u0000b" }, family: null }),
	];
	for (const note of notes) {
		const env: NodeJS.ProcessEnv = { ...before, [PODA_PARENT_ENV]: note };
		assert.equal(restoreParentEnv(env), false, note);
		assert.deepEqual(env, before, note);
	}
});

test("PODA parent env: the agents of a clean OpenCode get the user's OpenCode with all its providers", (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-parent-env-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const prepared = opencodeCleanConfig({ serverPath: "server.js", policy: { PODA_DO_CWD: "E:/p" }, nodePath: "node", cwdRoot: root });
	t.after(() => prepared.cleanup());
	const written = JSON.parse(readFileSync(join(prepared.env.XDG_CONFIG_HOME!, "opencode", "opencode.json"), "utf8")) as { mcp: { "idu-pi": { environment: Record<string, string> } } };
	const environment = written.mcp["idu-pi"].environment;
	assert.equal(environment.PODA_DO_CWD, "E:/p");
	// The MCP server's environment as OpenCode starts it: PODA's process minus the dropped variables, plus the recipe and the policy.
	const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !prepared.dropEnv.test(name)));
	const server: NodeJS.ProcessEnv = { ...inherited, ...prepared.env, ...environment };
	restoreParentEnv(server);
	for (const name of Object.keys(prepared.env)) assert.equal(server[name], process.env[name], `${name} is the user's again`);
	assert.equal(server.PODA_DO_CWD, "E:/p");
	assert.equal(PODA_PARENT_ENV in server, false);
});

test("PODA parent env: the Claude agents of a clean Claude read the user's CLAUDE.md again", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-parent-env-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = JSON.parse(readFileSync(writeIduDoMcpConfig(dir), "utf8")) as { mcpServers: { "idu-pi": { env: Record<string, string> } } };
	const server: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", ...config.mcpServers["idu-pi"].env };
	restoreParentEnv(server);
	assert.equal(server.CLAUDE_CODE_DISABLE_CLAUDE_MDS, process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS);
});

test("PODA parent env: codex, mcode, kimi, and qwen recipes record isolated home overrides for restoration", (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-parent-env-recipes-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const baseParams = {
		model: "auto",
		effort: "auto",
		text: "hola",
		sessionId: null,
		serverPath: "server.js",
		policy: { PODA_DO_CWD: "E:/p" },
		nodePath: "node",
		cwdRoot: join(root, "runtime"),
		userHome: join(root, "real-home"),
	};

	const codex = codexCleanLaunch(baseParams);
	assert.ok(codex.env.CODEX_HOME);
	const mcode = mcodeCleanLaunch(baseParams);
	t.after(() => mcode.cleanup());
	const mcodeJson = JSON.parse(readFileSync(join(mcode.env.MINIMAX_DATA_DIR!, "mcp.json"), "utf8")) as { mcpServers: { "idu-pi": { env: Record<string, string> } } };
	const kimi = kimiCleanLaunch(baseParams);
	const kimiJson = JSON.parse(readFileSync(join(kimi.env.KIMI_CODE_HOME!, "mcp.json"), "utf8")) as { mcpServers: { "idu-pi": { env: Record<string, string> } } };
	const qwen = qwenCleanLaunch(baseParams);
	const qwenJson = JSON.parse(readFileSync(join(qwen.env.HOME!, ".qwen", "settings.json"), "utf8")) as { mcpServers: { "idu-pi": { env: Record<string, string> } } };

	for (const [envObj, serverEnv] of [
		[mcode.env, mcodeJson.mcpServers["idu-pi"].env],
		[kimi.env, kimiJson.mcpServers["idu-pi"].env],
		[qwen.env, qwenJson.mcpServers["idu-pi"].env],
	] as const) {
		const simulated: NodeJS.ProcessEnv = { ...process.env, ...envObj, ...serverEnv };
		assert.equal(restoreParentEnv(simulated), true);
		for (const key of Object.keys(envObj)) assert.equal(simulated[key], process.env[key], `${key} restored`);
	}
});
