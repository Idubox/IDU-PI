import test from "node:test";
import assert from "node:assert/strict";
import {
	classifyMcpCommand,
	collectInventory,
	formatInventory,
	parseCodexMcpServers,
	parseNpmSpec,
	parseWingetUpgrade,
	readReleaseNotes,
	releaseNotesBetween,
	releaseNotesUrl,
	stripJsonComments,
	type InventoryDeps,
} from "../src/inventory.js";
import type { ToolStatus } from "../src/doctor.js";
import type { CapabilityReport } from "../src/cli-capabilities.js";

const HOME = "/home/u";
const NPM_ROOT = "/home/u/npm/node_modules";

const WINGET = [
	"   - \\ |",
	"Nombre                       Id                      Versión     Disponible  Origen",
	"--------------------------------------------------------------------------------------",
	"Antigravity IDE (User)       Google.AntigravityIDE   2.5.5       2.10.0      winget",
	"CapCut                       ByteDance.CapCut        9.7.0.4153  9.9.0.4252  winget",
	"Git                          Git.Git                 2.45.1      2.56.1.2    winget",
	"3 actualizaciones disponibles.",
].join("\n");

test("parseWingetUpgrade reads localized winget tables by column position", () => {
	const rows = parseWingetUpgrade(WINGET);
	assert.deepEqual(
		rows.map((r) => [r.id, r.installed, r.available]),
		[
			["Google.AntigravityIDE", "2.5.5", "2.10.0"],
			["ByteDance.CapCut", "9.7.0.4153", "9.9.0.4252"],
			["Git.Git", "2.45.1", "2.56.1.2"],
		],
	);
	assert.equal(rows[0].name, "Antigravity IDE (User)");
});

test("parseNpmSpec splits scoped and unscoped specs", () => {
	assert.deepEqual(parseNpmSpec("@upstash/context7-mcp@2.2.5"), { name: "@upstash/context7-mcp", version: "2.2.5" });
	assert.deepEqual(parseNpmSpec("@playwright/mcp@latest"), { name: "@playwright/mcp", version: "latest" });
	assert.deepEqual(parseNpmSpec("some-pkg"), { name: "some-pkg", version: null });
});

test("classifyMcpCommand recognises npx pins, dlx, uvx, scripts, remote and plain commands", () => {
	assert.deepEqual(classifyMcpCommand("npx", ["-y", "--package=@upstash/context7-mcp@2.2.5", "--", "context7-mcp"]), {
		type: "npm-pin",
		runner: "npx",
		name: "@upstash/context7-mcp",
		version: "2.2.5",
	});
	assert.deepEqual(classifyMcpCommand("corepack", ["pnpm", "dlx", "@playwright/mcp@latest"]), {
		type: "npm-pin",
		runner: "corepack",
		name: "@playwright/mcp",
		version: "latest",
	});
	assert.deepEqual(classifyMcpCommand("C:\\Users\\u\\.local\\bin\\uvx.exe", ["mcp-for-blender"]), { type: "pypi", runner: "C:\\Users\\u\\.local\\bin\\uvx.exe", name: "mcp-for-blender" });
	assert.deepEqual(classifyMcpCommand("node", ["/repo/dist/src/mcp-server.js"]), { type: "script", runner: "node", path: "/repo/dist/src/mcp-server.js" });
	// Command Code wraps a path with spaces in literal quotes.
	assert.deepEqual(classifyMcpCommand("node", ['"C:\\my repo\\dist\\src\\mcp-server.js"']), { type: "script", runner: "node", path: "C:\\my repo\\dist\\src\\mcp-server.js" });
	assert.deepEqual(classifyMcpCommand("codegraph", ["serve", "--mcp"]), { type: "command", runner: "codegraph" });
	assert.deepEqual(classifyMcpCommand(undefined, [], "https://mcp.example.com"), { type: "remote", url: "https://mcp.example.com" });
});

test("stripJsonComments keeps strings that contain comment markers", () => {
	const text = '{\n // note\n "url": "http://x//y", /* block */ "a": [1,2,],\n}';
	assert.deepEqual(JSON.parse(stripJsonComments(text)), { url: "http://x//y", a: [1, 2] });
});

test("parseCodexMcpServers reads command, multi-line args and url", () => {
	const toml = [
		"[mcp_servers.codegraph]",
		'command = "codegraph"',
		'args = ["serve",',
		'  "--mcp"]',
		"",
		"[mcp_servers.node_repl.env]",
		'FOO = "1"',
		"",
		"[mcp_servers.remote]",
		'url = "https://r.example"',
		"[profiles.x]",
		'command = "ignored"',
	].join("\n");
	assert.deepEqual(parseCodexMcpServers(toml), {
		codegraph: { command: "codegraph", args: ["serve", "--mcp"] },
		remote: { url: "https://r.example" },
	});
});

function family(name: string, over: Partial<ToolStatus> = {}): ToolStatus {
	return { name: name as ToolStatus["name"], path: `/bin/${name}`, version: "1.0.0", source: "go-module", module: null, latest: "1.0.0", updateAvailable: false, needsRestart: false, pendingAction: null, update: `idu-pi update --${name}`, notes: [], ...over };
}

function fakeDeps(over: Partial<InventoryDeps> = {}): InventoryDeps {
	const files: Record<string, string> = {
		[`${HOME}/.claude.json`]: JSON.stringify({
			mcpServers: {
				codegraph: { command: "codegraph", args: ["serve", "--mcp"] },
				context7: { command: "npx", args: ["-y", "--package=@upstash/context7-mcp@2.2.5", "--", "context7-mcp"] },
				cloud: { type: "http", url: "https://cloud.example/mcp" },
			},
		}),
		[`${HOME}/.pi/agent/mcp.json`]: JSON.stringify({
			mcpServers: {
				codegraph: { command: "codegraph", args: ["serve", "--mcp"] },
				playwright: { command: "corepack", args: ["pnpm", "dlx", "@playwright/mcp@latest"] },
			},
		}),
		[`${NPM_ROOT}/@colbymchenry/codegraph/package.json`]: JSON.stringify({ name: "@colbymchenry/codegraph", bin: { codegraph: "dist/cli.js" }, repository: { url: "git+https://github.com/colbymchenry/codegraph.git" } }),
		[`${NPM_ROOT}/gentle-pi/package.json`]: JSON.stringify({ name: "gentle-pi", bin: { "gentle-shell": "bin/x.mjs" }, scripts: { postinstall: "node x" } }),
		[`${NPM_ROOT}/ccstatusline/package.json`]: JSON.stringify({ name: "ccstatusline", bin: "dist/index.js" }),
	};
	return {
		home: HOME,
		platform: "win32",
		readText: (p) => files[p.replace(/\\/g, "/")] ?? null,
		exists: () => false,
		which: (c) => (["codegraph", "npx", "node"].includes(c) ? `/usr/bin/${c}` : null),
		run: (command, args) => {
			const key = [command, ...args].join(" ");
			if (key === "npm root -g") return { status: 0, stdout: `${NPM_ROOT}\n`, stderr: "" };
			if (key === "npm ls -g --json --depth=0")
				return {
					status: 0,
					stdout: JSON.stringify({ dependencies: { "@colbymchenry/codegraph": { version: "1.1.4" }, "gentle-pi": { version: "5.1.0" }, ccstatusline: { version: "2.2.34" } } }),
					stderr: "",
				};
			if (key === "npm outdated -g --json")
				return { status: 1, stdout: JSON.stringify({ "@colbymchenry/codegraph": { current: "1.1.4", latest: "1.6.7" }, "gentle-pi": { current: "5.1.0", latest: "5.2.1" } }), stderr: "" };
			if (command === "winget") return { status: 0, stdout: WINGET, stderr: "" };
			return { status: 1, stdout: "", stderr: `unexpected ${key}` };
		},
		fetchJson: async (url) =>
			url === "https://registry.npmjs.org/@upstash%2Fcontext7-mcp/latest" ? { version: "2.3.0", repository: { type: "git", url: "https://github.com/upstash/context7.git" } } : null,
		doctor: async () => [family("idu-pi", { source: "repo", latest: "abc1234", update: "idu-pi update --idupi" }), family("gentle-ai", { version: "5.1.0", latest: "5.2.0", updateAvailable: true, module: "github.com/gentleman-programming/gentle-ai/v5/cmd/gentle-ai" }), family("engram"), family("gentle-pi", { source: "npm" })],
		wingetWatch: [],
		...over,
	};
}

test("collectInventory finds updates across the family, npm globals, MCP pins and anchored winget apps", async () => {
	const items = await collectInventory(fakeDeps());
	const byId = new Map(items.map((i) => [i.id, i]));

	const gentle = byId.get("family:gentle-ai")!;
	assert.equal(gentle.updateAvailable, true);
	assert.deepEqual(gentle.update, ["idu-pi", "update", "--gentle-ai"]);

	// gentle-pi is family, but it is updated through npm and needs its install script.
	const gpi = byId.get("npm:gentle-pi")!;
	assert.equal(gpi.kind, "family");
	assert.deepEqual(gpi.update, ["npm", "install", "-g", "gentle-pi@5.2.1", "--allow-scripts=gentle-pi"]);
	assert.equal(byId.has("family:gentle-pi"), false, "gentle-pi must not be listed twice");

	// codegraph is a global npm CLI that two harnesses run as an MCP server.
	const cg = byId.get("npm:@colbymchenry/codegraph")!;
	assert.equal(cg.installed, "1.1.4");
	assert.equal(cg.latest, "1.6.7");
	assert.deepEqual(cg.usedBy, ["mcp codegraph (claude, pi)"]);
	assert.deepEqual(cg.update, ["npm", "install", "-g", "@colbymchenry/codegraph@1.6.7"]);

	const ctx = byId.get("npm-pin:@upstash/context7-mcp")!;
	assert.equal(ctx.installed, "2.2.5");
	assert.equal(ctx.latest, "2.3.0");
	assert.equal(ctx.updateAvailable, true);
	assert.equal(ctx.update, null, "a pinned MCP is updated by editing its config, never silently");
	assert.match(ctx.notes.join(" "), /\.claude\.json/);

	const pw = byId.get("mcp:playwright")!;
	assert.equal(pw.status, "broken");
	assert.match(pw.notes.join(" "), /corepack.*not on PATH/);

	assert.equal(byId.get("mcp:cloud")!.source, "remote");

	const agy = byId.get("winget:Google.AntigravityIDE")!;
	assert.equal(agy.updateAvailable, true);
	assert.deepEqual(agy.update?.slice(0, 5), ["winget", "upgrade", "--id", "Google.AntigravityIDE", "--exact"]);
	assert.ok(byId.has("winget:Git.Git"));
	assert.equal(byId.has("winget:ByteDance.CapCut"), false, "apps outside the anchor list stay out");

	// Release notes for the "ver novedades" button.
	assert.equal(cg.notesUrl, "https://github.com/colbymchenry/codegraph/releases");
	assert.equal(ctx.notesUrl, "https://github.com/upstash/context7/releases");
	assert.equal(gentle.notesUrl, "https://github.com/gentleman-programming/gentle-ai/releases");
	assert.equal(agy.notesUrl, null);
	assert.equal(byId.get("npm:ccstatusline")!.notesUrl, "https://www.npmjs.com/package/ccstatusline?activeTab=versions");

	const shown = formatInventory(items);
	assert.match(shown, /gentle-ai/);
	assert.match(shown, /playwright.*broken/);
	assert.doesNotMatch(shown, /ccstatusline/, "current items stay hidden by default");
	assert.match(formatInventory(items, { all: true }), /ccstatusline/);
});

test("inventory tells a CLI that does not work from one never checked, reading only the saved report", async () => {
	const report: CapabilityReport = {
		harness: "gentle-shell",
		version: "5.1.0",
		sha: "s",
		contract: "c",
		at: "",
		tookMs: 1,
		checks: [{ id: "start", state: "failed", detail: "it did not finish a task with PODA's flags (code 0)" }],
	};
	const items = await collectInventory(fakeDeps({ capabilityReports: { "gentle-shell": report } }), { offline: true });
	const broken = items.find((i) => i.id === "npm:gentle-pi")!;
	assert.deepEqual(broken.capability, { state: "not-operational", reason: "it did not finish a task with PODA's flags (code 0)" });
	const list = formatInventory(items);
	assert.match(list, /gentle-pi: not operational: it did not finish a task with PODA's flags/);
	assert.match(list, /not operational/);

	const unchecked = await collectInventory(fakeDeps(), { offline: true });
	const never = unchecked.find((i) => i.id === "npm:gentle-pi")!;
	assert.deepEqual(never.capability, { state: "not-checked", reason: "not checked" });
	assert.match(formatInventory(unchecked), /not checked/);
	assert.equal(JSON.parse(JSON.stringify(never)).capability.state, "not-checked");
});

test("collectInventory honours a configured winget watch list and works offline", async () => {
	const items = await collectInventory(fakeDeps({ wingetWatch: ["ByteDance.CapCut"] }), { offline: true });
	const byId = new Map(items.map((i) => [i.id, i]));
	assert.ok(byId.has("winget:ByteDance.CapCut"));
	const ctx = byId.get("npm-pin:@upstash/context7-mcp")!;
	assert.equal(ctx.latest, null, "offline never calls the registry");
	assert.equal(ctx.updateAvailable, null);
});

test("releaseNotesUrl turns npm repository fields into a GitHub releases page", () => {
	assert.equal(releaseNotesUrl("git+https://github.com/openai/codex.git"), "https://github.com/openai/codex/releases");
	assert.equal(releaseNotesUrl({ url: "git+ssh://git@github.com/a/b.git" }), "https://github.com/a/b/releases");
	assert.equal(releaseNotesUrl("github:a/b"), "https://github.com/a/b/releases");
	assert.equal(releaseNotesUrl("https://github.com/remotion-dev/remotion/tree/main/packages/cli"), "https://github.com/remotion-dev/remotion/releases");
	assert.equal(releaseNotesUrl("https://gitlab.com/x/y.git"), "https://gitlab.com/x/y");
	assert.equal(releaseNotesUrl(undefined), null);
});

test("releaseNotesBetween keeps only the releases after the installed version up to the latest, newest first", () => {
	const releases = [
		{ tag_name: "v1.6.7", body: "seven", prerelease: false },
		{ tag_name: "v1.7.0-alpha.1", body: "alpha", prerelease: true },
		{ tag_name: "v1.6.3", body: "three" },
		{ tag_name: "v1.1.4", body: "installed" },
		{ tag_name: "rust-v0.1", body: "other track" },
	];
	assert.deepEqual(
		releaseNotesBetween(releases, "1.1.4", "1.6.7").map((r: { version: string; body: string }) => [r.version, r.body]),
		[
			["1.6.7", "seven"],
			["1.6.3", "three"],
		],
	);
});

test("readReleaseNotes gathers GitHub release bodies for an item, and winget show for an app", async () => {
	const deps = fakeDeps({
		fetchJson: async (url) =>
			url === "https://api.github.com/repos/colbymchenry/codegraph/releases?per_page=30&page=1"
				? [
						{ tag_name: "v1.6.7", body: "codex hook" },
						{ tag_name: "v1.1.4", body: "old" },
					]
				: null,
	});
	const items = await collectInventory(deps, { offline: true });
	const cg = items.find((i) => i.id === "npm:@colbymchenry/codegraph")!;
	cg.latest = "1.6.7";
	const notes = await readReleaseNotes(cg, deps);
	assert.equal(notes.url, "https://github.com/colbymchenry/codegraph/releases");
	assert.deepEqual(notes.releases.map((r) => r.version), ["1.6.7"]);
	assert.match(notes.text, /## 1\.6\.7\n\ncodex hook/);

	const agy = items.find((i) => i.id === "winget:Google.AntigravityIDE")!;
	const shown = await readReleaseNotes(agy, { ...deps, run: (c, a) => (c === "winget" && a[0] === "show" ? { status: 0, stdout: "Notas de la versión:\n  faster agents\n", stderr: "" } : deps.run(c, a)) });
	assert.match(shown.text, /faster agents/);

	const none = await readReleaseNotes({ ...cg, notesUrl: null }, deps);
	assert.equal(none.text, "");
});
