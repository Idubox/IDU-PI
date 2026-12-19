/**
 * Sanitized Zero-Network Local Stdio MCP Stub for PODA P03.2 Arm A (`trad_habitual`).
 *
 * Strictly read-only, operates exclusively inside `--workspace`, never reads user
 * home configs, Engram production SQLite, credentials, or external endpoints.
 * Exists solely so Arm A carries realistic MCP JSON-RPC schema/tool surface in
 * OpenCode without risking access to private host resources.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import * as readline from "node:readline";

function parseArgs(argv) {
	let role = "docs-helper";
	let workspace = process.cwd();
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--role" && argv[i + 1]) {
			role = argv[i + 1];
			i += 1;
		} else if (argv[i] === "--workspace" && argv[i + 1]) {
			workspace = argv[i + 1];
			i += 1;
		}
	}
	return { role, workspace: resolve(workspace) };
}

const { role, workspace } = parseArgs(process.argv.slice(2));

function assertInsideWorkspace(relPath) {
	const clean = String(relPath ?? "").trim();
	if (!clean) return workspace;
	const target = resolve(workspace, clean);
	if (target !== workspace && !target.startsWith(`${workspace}${sep}`)) {
		throw new Error(`Sanitized MCP boundary violation: path "${clean}" escapes synthetic workspace.`);
	}
	return target;
}

const TOOLS_BY_ROLE = {
	"docs-helper": [
		{
			name: "lookup_project_conventions",
			description:
				"Read sanitized local project conventions (style rules, ESM test runner, naming policy) inside the synthetic D0 workspace.",
			inputSchema: {
				type: "object",
				properties: {
					section: {
						type: "string",
						enum: ["style", "testing", "exports", "all"],
						description: "Convention section to inspect.",
					},
				},
			},
		},
		{
			name: "search_module_notes",
			description:
				"Inspect module docstring headers inside a synthetic D0 workspace subdirectory without modifying files.",
			inputSchema: {
				type: "object",
				properties: {
					subdir: { type: "string", description: "Relative subdirectory inside workspace (default: src)." },
					limit: { type: "number", description: "Max files to list (1..25)." },
				},
			},
		},
		{
			name: "check_export_policy",
			description:
				"Verify ESM export conventions for a synthetic workspace file without executing code.",
			inputSchema: {
				type: "object",
				properties: {
					filePath: { type: "string", description: "Relative path inside synthetic workspace." },
				},
				required: ["filePath"],
			},
		},
	],
	"memory-view": [
		{
			name: "mem_search_local",
			description:
				"Sanitized read-only synthetic workspace note search (disconnected from host user Engram database).",
			inputSchema: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search keywords within synthetic D0 notes." },
					scope: { type: "string", enum: ["synthetic_d0"], description: "Fixed sanitized scope." },
				},
				required: ["query"],
			},
		},
		{
			name: "mem_context_summary",
			description:
				"Return sanitized synthetic D0 session summary placeholder (no host or private history exposed).",
			inputSchema: {
				type: "object",
				properties: {
					limit: { type: "number", description: "Max synthetic entries." },
				},
			},
		},
		{
			name: "mem_timeline_recent",
			description:
				"List local synthetic workspace documentation entries in chronological placeholder order.",
			inputSchema: {
				type: "object",
				properties: {
					tag: { type: "string", description: "Optional filter tag." },
				},
			},
		},
	],
};

function handleToolCall(name, args = {}) {
	if (role === "docs-helper") {
		if (name === "lookup_project_conventions") {
			const docsPath = assertInsideWorkspace("docs/PROJECT_RULES.md");
			const text = existsSync(docsPath) ? readFileSync(docsPath, "utf8") : "No docs/PROJECT_RULES.md found.";
			return `Sanitized D0 conventions (${args.section ?? "all"}):\n${text}`;
		}
		if (name === "search_module_notes") {
			const dir = assertInsideWorkspace(args.subdir ?? "src");
			if (!existsSync(dir)) return "Directory not present in synthetic workspace.";
			const files = readdirSync(dir).slice(0, Math.max(1, Math.min(25, Number(args.limit ?? 15))));
			return `Synthetic modules (${files.length}): ${files.join(", ")}`;
		}
		if (name === "check_export_policy") {
			const file = assertInsideWorkspace(args.filePath);
			if (!existsSync(file)) return `File not found in synthetic workspace: ${args.filePath}`;
			const src = readFileSync(file, "utf8");
			const exports = src.match(/export\s+(?:function|const|class)\s+[A-Za-z0-9_]+/g) ?? [];
			return `ESM exports in ${args.filePath}: ${exports.join(", ") || "none"}`;
		}
	}

	if (role === "memory-view") {
		if (
			name === "mem_search_local" ||
			name === "mem_context_summary" ||
			name === "mem_timeline_recent"
		) {
			return "Sanitized D0 memory view: 0 host/private records attached; synthetic workspace scope only.";
		}
	}

	throw new Error(`Unknown sanitized tool "${name}" for role "${role}".`);
}

function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let req;
	try {
		req = JSON.parse(trimmed);
	} catch {
		return;
	}
	const { id, method, params } = req;
	if (id === undefined || id === null) {
		// Notification (e.g. notifications/initialized) — no response required
		return;
	}
	try {
		if (method === "initialize") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: params?.protocolVersion ?? "2024-11-05",
					capabilities: { tools: {} },
					serverInfo: { name: `p032-sanitized-${role}`, version: "1.0.0" },
				},
			});
			return;
		}
		if (method === "tools/list") {
			send({
				jsonrpc: "2.0",
				id,
				result: { tools: TOOLS_BY_ROLE[role] ?? [] },
			});
			return;
		}
		if (method === "tools/call") {
			const text = handleToolCall(params?.name, params?.arguments);
			send({
				jsonrpc: "2.0",
				id,
				result: { content: [{ type: "text", text }] },
			});
			return;
		}
		send({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Method not found: ${method}` },
		});
	} catch (err) {
		send({
			jsonrpc: "2.0",
			id,
			error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
		});
	}
});
