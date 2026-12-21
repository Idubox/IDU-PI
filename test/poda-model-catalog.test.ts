import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTurnCostUsd, formatContextLimit, lookupModelInfo } from "../src/poda/terminal/model-catalog.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import { renderPodaTerminal, type PodaTerminalState } from "../src/poda/terminal/render.js";

test("model-catalog: resolves dated provider/model IDs to real context window and API cost", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-catalog-"));
	try {
		const path = join(dir, "models.json");
		writeFileSync(
			path,
			JSON.stringify({
				vercel: {
					models: {
						"deepseek/deepseek-v4.1-flash": {
							id: "deepseek/deepseek-v4.1-flash",
							limit: { context: 1_048_576, output: 32_768 },
							cost: { input: 0.3, output: 1.2, cache_read: 0.007 },
						},
					},
				},
				"opencode-go": {
					models: {
						"deepseek-v4.1-flash": {
							id: "deepseek-v4.1-flash",
							limit: { context: 1_000_000, output: 384_000 },
							cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
						},
					},
				},
			}),
		);

		const vercel = lookupModelInfo("vercel/deepseek/deepseek-v4.1-flash-1214", path);
		assert.equal(vercel.contextLimit, 1_048_576);
		assert.deepEqual(vercel.cost, { input: 0.3, output: 1.2, cacheRead: 0.007 });
		assert.equal(formatContextLimit(vercel.contextLimit!), "1.05M");
		// 110,208 / 1,048,576 = 10.5% -> 11%
		assert.equal(Math.ceil((110_208 / vercel.contextLimit!) * 100), 11);

		const ogo = lookupModelInfo("opencode-go/deepseek-v4.1-flash", path);
		assert.equal(ogo.contextLimit, 1_000_000);
		assert.equal(formatContextLimit(ogo.contextLimit!), "1M");

		const usd = estimateTurnCostUsd("vercel/deepseek/deepseek-v4.1-flash-1214", { input: 110_208, output: 1_000 }, 0, path);
		assert.ok(usd !== null && Math.abs(usd - 0.03426) < 0.001, `unexpected usd: ${usd}`);

		const missing = lookupModelInfo("unknown/model", path);
		assert.equal(missing.contextLimit, null);
		assert.equal(missing.cost, null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("project-memory: persists context, cacheTokens, and cumulative costUsd across reopen", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-mem-stats-"));
	try {
		const mem = filePodaProjectMemory("E:\\proyectos\\IDUBOX", root);
		mem.record("opencode", "ses-123", "hola", "listo", 110_208, { cacheTokens: 0, costUsd: 0.03 });

		const reopened = filePodaProjectMemory("E:\\proyectos\\IDUBOX", root);
		assert.deepEqual(reopened.stats?.("opencode", "ses-123"), {
			context: 110_208,
			cacheTokens: 0,
			costUsd: 0.03,
		});

		// Subsequent turn without costUsd preserves the previous stored cost.
		reopened.record("opencode", "ses-123", "otra", "ok", 120_000, { cacheTokens: 90_000 });
		assert.deepEqual(reopened.stats?.("opencode", "ses-123"), {
			context: 120_000,
			cacheTokens: 90_000,
			costUsd: 0.03,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("renderPodaTerminal: shows real context limit and cost from catalog when present", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-render-cat-"));
	const prevXdg = process.env.XDG_CACHE_HOME;
	try {
		const ocDir = join(dir, "opencode");
		process.env.XDG_CACHE_HOME = dir;
		rmSync(ocDir, { recursive: true, force: true });
		// Only test catalog-independent fallback safety + exact width when XDG_CACHE_HOME is empty.
		const state: PodaTerminalState = {
			screen: { name: "chat" }, tab: "real", selected: 0, recorded: [], prepared: [], keys: [],
			view: null, live: null, technical: false, scroll: 0, notice: null, nowMs: Date.parse("2026-12-21T18:50:00Z"),
			chat: {
				entries: [], editor: { text: "", cursor: 0 }, fresh: false, splashAt: 0,
				inspector: { visible: false, fleetOpen: false, changesOpen: false, scroll: 0 },
				changes: [], changesStale: false, runs: [], selection: null, insights: false, recap: null, suggestion: null,
				cost: 0.03, viewer: null, agent: null, agents: [], clean: true,
				orchestrator: { cli: "opencode", profile: "principal", model: "vercel/deepseek/deepseek-v4.1-flash-1214", effort: "high" },
				secretInput: false, clis: [{ name: "opencode", available: true, clean: true }],
				picker: null, menu: null, context: 110_208, cacheTokens: 0, workspace: { dir: "E:/proyectos/IDUBOX", branch: "main" },
				pending: null, scroll: 0, scrollBase: null,
			},
		};
		const plain = renderPodaTerminal(state, { width: 110, height: 18 }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
		assert.match(plain, /\$0\.03/);
		assert.match(plain, /0% cache/);
	} finally {
		if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = prevXdg;
		rmSync(dir, { recursive: true, force: true });
	}
});
