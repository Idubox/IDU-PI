#!/usr/bin/env node
import { readPackageVersion } from "./version.js";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import {
	EXPERIMENTAL_TOOL_HANDLERS,
	setWorkerNotificationSink,
	stopAllRunWatchers,
	TOOL_HANDLERS,
} from "./mcp-handlers.js";
import { IDU_DO_MCP_TOOL } from "./idu-do.js";

export type McpSurfaceProfile = "canonical" | "canonical+idu_do" | "idu_do_only";

export function resolveMcpSurfaceProfile(env: NodeJS.ProcessEnv = process.env): McpSurfaceProfile {
	const raw = env.IDU_MCP_PROFILE?.trim().toLowerCase();
	if (raw === "idu_do_only") return "idu_do_only";
	if (raw === "canonical+idu_do" || env.IDU_ENABLE_IDU_DO === "1") return "canonical+idu_do";
	return "canonical";
}

export function getActiveMcpTools(profile: McpSurfaceProfile = resolveMcpSurfaceProfile()) {
	if (profile === "idu_do_only") return [IDU_DO_MCP_TOOL];
	if (profile === "canonical+idu_do") return [...TOOLS, IDU_DO_MCP_TOOL];
	return TOOLS;
}

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id?: string | number | null;
	result?: unknown;
	error?: {
		code: number;
		message: string;
		data?: unknown;
	};
}

/**
 * A worker must not see idu-pi at all (ONE ORCHESTRATOR RULE).
 */
function isWorkerProcess(): boolean {
	return process.env.IDU_WORKER === "true";
}

const WORKER_HIDDEN_TOOL_ERROR =
	"idu-pi is not available inside a delegated worker. " +
	"Workers run on their own harness (native subagents, skills, codegraph, engram) and " +
	"cannot re-enter the orchestrator. Ask the orchestrator if you need something delegated.";

/**
 * 7 canonical permission-bounded MCP tools with flat JSON Schemas and
 * telegraphic descriptions (no oneOf/anyOf). Permission boundaries stay strict:
 * read-only inspection (`idu_project`, `idu_worker`, `idu_machine_inspect`),
 * benign leases (`idu_machine_lease`), governance (`idu_decide`), worker
 * execution (`idu_delegate`), and destructive reclamation (`idu_machine_reap`).
 */
export const TOOLS = [
	{
		name: "idu_project",
		description:
			"Read-only project checks: status, preflight/postflight, capabilities/quotas, sessions.",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["status", "preflight", "postflight", "capabilities", "sessions"],
				},
				project_path: { type: "string", description: "Repo path (default: cwd)." },
				projectPath: { type: "string", description: "Alias: project_path." },
				working_dir: { type: "string", description: "Workspace dir (pre/postflight)." },
				cwd: { type: "string", description: "Alias: working_dir." },
				request: { type: "string", description: "Task (preflight)." },
				expected_files: {
					type: "array",
					items: { type: "string" },
					description: "Expected files (pre/postflight).",
				},
				change_mode: {
					type: "string",
					enum: ["additive", "refactor", "modification", "destructive"],
				},
				task_id: { type: "string", description: "Task ID (postflight)." },
				fleet: { type: "string", description: "Fleet name." },
				include_quota: { type: "boolean", description: "Include quota (cached 10m)." },
				only_quota: { type: "boolean", description: "Quota array only." },
				fresh_quota: { type: "boolean", description: "Bypass 10m cache." },
			},
			required: ["action"],
		},
	},
	{
		name: "idu_worker",
		description:
			"Read-only worker lifecycle. Short-slice wait; CLI fallback: `idu-pi wait <runId> --timeout 540000`.",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["status", "wait", "result"],
					description: "status | wait | result.",
				},
				run_id: { type: "string", description: "Worker run ID." },
				run_ids: {
					type: "array",
					items: { type: "string" },
					description: "Run IDs for wait (wakes on any).",
				},
				timeout_ms: {
					type: "number",
					description: "Wait slice ms (30000).",
				},
				verbose: { type: "boolean", description: "Include raw stdout/stderr." },
			},
			required: ["action"],
		},
	},
	{
		name: "idu_delegate",
		description: "Spawn external CLI workers (IDU_WORKER=true).",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["run", "parallel"],
					description: "run (one) | parallel (async batch).",
				},
				task: { type: "string", description: "Prompt (required for run)." },
				profile: { type: "string", description: "Role (explore, audit...) or slot (audit-2)." },
				tasks: {
					type: "array",
					description: "Batch items (required for parallel).",
					items: {
						type: "object",
						properties: {
							task: { type: "string" },
							profile: { type: "string" },
							fleet: { type: "string" },
							working_dir: { type: "string" },
							verbose: { type: "boolean" },
							session_id: { type: "string" },
							parent_session_id: { type: "string" },
							fork: { type: "boolean" },
							allow_engram_write: { type: "boolean" },
							stock: { type: "boolean" },
							allowed_mcps: { type: "array", items: { type: "string" } },
							repo: { type: "string" },
							tools: { type: "string" },
						},
						required: ["task", "profile"],
					},
				},
				fleet: { type: "string", description: "Fleet; omit=auto tier." },
				repo: { type: "string", description: "Lab: public repo URL, or '.' to attack yours." },
				tools: { type: "string", description: "Debian packages for the lab (a,b)." },
				working_dir: { type: "string", description: "Worker cwd." },
				cwd: { type: "string", description: "Alias for working_dir." },
				async: {
					type: "boolean",
					description: "Run detached; wait via idu_worker(wait) or `idu-pi wait <runId> --timeout 540000` (do NOT use --follow).",
				},
				timeout_ms: { type: "number", description: "Timeout ms (300000)." },
				context_files: { type: "array", items: { type: "string" } },
				verbose: { type: "boolean", description: "Include raw logs." },
				session_id: { type: "string", description: "Session to resume." },
				parent_session_id: { type: "string", description: "Parent session." },
				fork: { type: "boolean", description: "Fork from session_id." },
				force: { type: "boolean", description: "Cross-harness resume." },
				allow_engram_write: { type: "boolean", description: "Allow Engram writes." },
				stock: { type: "boolean", description: "Stock capsule (no global MCPs/skills)." },
				allowed_mcps: {
					type: "array",
					items: { type: "string" },
					description: "Selective MCP allowlist (implies stock).",
				},
			},
			required: ["action"],
		},
	},
	{
		name: "idu_decide",
		description: "Decision ledger (record/list) and Kev/Jev/deterministic option arbitration.",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["record", "list", "arbitrate"],
					description: "record | list | arbitrate.",
				},
				project_id: { type: "string", description: "Project ID (required for record; filter for list)." },
				decision: { type: "string", description: "Decision summary (required for record)." },
				decided_by: { type: "string", description: "Decider name (required for record)." },
				target_kind: { type: "string", description: "Target component (required for record)." },
				target_id: { type: "string", description: "Target subject ID (required for record)." },
				rationale: { type: "string", description: "Technical rationale (record)." },
				profile_ref: { type: "string", description: "Optional profile ref (record)." },
				limit: { type: "number", description: "Max entries (list, default: 20)." },
				options: { type: "array", description: "Options to arbitrate: 'id:desc' or {id,description}." },
				state_summary: { type: "string", description: "Context summary (arbitrate)." },
				stateSummary: { type: "string", description: "Alias for state_summary." },
				threshold: { type: "number", description: "Confidence threshold 0..1 (default: 0.85)." },
				offline: { type: "boolean", description: "Force deterministic offline arbitration." },
				working_dir: { type: "string", description: "Workspace dir for local .env (arbitrate)." },
				cwd: { type: "string", description: "Alias for working_dir." },
			},
			required: ["action"],
		},
	},
	{
		name: "idu_machine_inspect",
		description:
			"Read-only machine ecosystem inspection: status snapshot, expiring reap plan, Floorplan RAM disk map, SQLite disk queries, and startup audit.",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["status", "reap_plan", "disk_map", "disk_query", "startup_audit"],
					description: "status | reap_plan | disk_map | disk_query | startup_audit.",
				},
				include: {
					type: "array",
					items: {
						type: "string",
						enum: ["summary", "hardware", "live", "processes", "residuals", "sessions", "ports", "flags", "warnings"],
					},
					description: "Sections for action='status' (processes is opt-in).",
				},
				project_path: { type: "string", description: "Project path echoed in status." },
				fresh: { type: "boolean", description: "Force fresh OS probe (status)." },
				scope: {
					type: "string",
					enum: ["residual", "unclaimed", "third-party", "anomaly"],
					description: "Planning scope for action='reap_plan' (default: residual).",
				},
				focus: {
					type: "string",
					enum: ["ambiguous", "all", "duplicates", "cold", "caches"],
					description: "Focus filter for disk_map / disk_query (default: ambiguous).",
				},
				node_ids: { type: "array", items: { type: "string" }, description: "Isolate specific Floorplan node IDs." },
				cold_days: { type: "number", description: "Coldness mtime threshold in days (default: 180)." },
				open_browser: { type: "boolean", description: "Open browser for disk_map (default: true)." },
				export_only: { type: "boolean", description: "Return disk_map JSON without binding a port." },
				idle_timeout_ms: { type: "number", description: "Floorplan server idle close ms (default: 180000)." },
			},
			required: ["action"],
		},
	},
	{
		name: "idu_machine_lease",
		description: "Benign machine-ecosystem bookkeeping: session check-in, heartbeat, and process/port/artifact claims.",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["register", "heartbeat", "claim", "release"],
					description: "register | heartbeat | claim | release.",
				},
				session_id: { type: "string", description: "Owning session ID." },
				kind: { type: "string", enum: ["process", "port", "artifact"], description: "Resource kind (claim)." },
				claim_id: { type: "string", description: "Single claim to release (omit to release all)." },
				pid: { type: "number", description: "Process ID to claim." },
				port: { type: "number", description: "Listening port to claim." },
				path: { type: "string", description: "Artifact path to claim." },
				purpose: { type: "string", description: "Claim reason (required for claim)." },
				regenerable: { type: "boolean", description: "Artifact is cheap to rebuild." },
				ttl_ms: { type: "number", description: "Lease TTL ms (default: 86400000)." },
				stop_hint: { type: "string", description: "Whitelisted graceful stop command (e.g. 'gradlew --stop')." },
			},
			required: ["action"],
		},
	},
	{
		name: "idu_machine_reap",
		description:
			"Destructive two-phase reclamation: execute a validated process reap plan or reversible disk quarantine plan using its expiring plan_token.",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["apply", "disk_apply"],
					description: "apply (process reap plan) | disk_apply (reversible disk plan).",
				},
				plan_token: { type: "string", description: "Expiring token from reap_plan or disk_map (required)." },
				include: {
					type: "array",
					items: { type: "string" },
					description: "Target IDs (required for non-residual process scopes; narrows residual plans).",
				},
			},
			required: ["action"],
		},
	},
];

export interface LegacyToolAlias {
	tool: string;
	defaultArgs?: Record<string, unknown>;
}

/**
 * Silent backwards-compatibility map: hidden from `tools/list` (0 prompt tokens)
 * but transparently resolved in `tools/call` so existing scripts, prompts, and
 * un-updated sessions keep working cleanly during transition.
 */
export const LEGACY_TOOL_ALIASES: Record<string, LegacyToolAlias> = {
	idu_status: { tool: "idu_project", defaultArgs: { action: "status" } },
	idu_project_status: { tool: "idu_project", defaultArgs: { action: "status" } },
	idu_preflight: { tool: "idu_project", defaultArgs: { action: "preflight" } },
	idu_postflight: { tool: "idu_project", defaultArgs: { action: "postflight" } },
	idu_capabilities: { tool: "idu_project", defaultArgs: { action: "capabilities" } },
	idu_session_list: { tool: "idu_project", defaultArgs: { action: "sessions" } },
	idu_worker_status: { tool: "idu_worker", defaultArgs: { action: "status" } },
	idu_worker_wait: { tool: "idu_worker", defaultArgs: { action: "wait" } },
	idu_worker_result: { tool: "idu_worker", defaultArgs: { action: "result" } },
	idu_delegate_parallel: { tool: "idu_delegate", defaultArgs: { action: "parallel" } },
	idu_decision_record: { tool: "idu_decide", defaultArgs: { action: "record" } },
	idu_decision_list: { tool: "idu_decide", defaultArgs: { action: "list" } },
	idu_arbitrate: { tool: "idu_decide", defaultArgs: { action: "arbitrate" } },
	idu_machine_status: { tool: "idu_machine_inspect", defaultArgs: { action: "status" } },
	idu_machine_disk_map: { tool: "idu_machine_inspect", defaultArgs: { action: "disk_map" } },
	idu_machine_claim: { tool: "idu_machine_lease" },
};

export interface ResolvedToolInvocation {
	toolName: string;
	args: Record<string, unknown>;
	legacyAliasUsed?: string;
	error?: string;
}

/**
 * Translates legacy tool names and legacy parameter shapes (`idu_delegate`
 * without `action`, `idu_machine_reap` with `mode: "plan" | "apply"`) into the
 * canonical 7-tool surface before closed-schema validation runs.
 */
export function resolveToolInvocation(
	rawName: string,
	rawArgs: Record<string, unknown>,
): ResolvedToolInvocation {
	const alias = LEGACY_TOOL_ALIASES[rawName];
	if (alias) {
		return {
			toolName: alias.tool,
			args: { ...(alias.defaultArgs ?? {}), ...rawArgs },
			legacyAliasUsed: rawName,
		};
	}

	// Canonical `idu_delegate` called with legacy shape (omits `action`).
	if (rawName === "idu_delegate" && rawArgs.action === undefined) {
		return {
			toolName: "idu_delegate",
			args: { action: "run", ...rawArgs },
			legacyAliasUsed: "idu_delegate(legacy)",
		};
	}

	// Canonical `idu_machine_reap` called with legacy `{ mode: "plan" | "apply" }` shape.
	if (rawName === "idu_machine_reap" && rawArgs.action === undefined && rawArgs.mode !== undefined) {
		const { mode, ...rest } = rawArgs;
		if (mode === "plan") {
			return {
				toolName: "idu_machine_inspect",
				args: { action: "reap_plan", ...rest },
				legacyAliasUsed: "idu_machine_reap(mode=plan)",
			};
		}
		if (mode === "apply") {
			return {
				toolName: "idu_machine_reap",
				args: { action: "apply", ...rest },
				legacyAliasUsed: "idu_machine_reap(mode=apply)",
			};
		}
		return {
			toolName: "idu_machine_reap",
			args: rest,
			error: `Invalid legacy mode '${String(mode)}' for idu_machine_reap. Use idu_machine_inspect(action='reap_plan') or idu_machine_reap(action='apply').`,
		};
	}

	return { toolName: rawName, args: rawArgs };
}

export function validateToolInput(
	schema: Record<string, any> | undefined,
	args: Record<string, unknown>,
): { valid: boolean; errors: string[] } {
	if (!schema || typeof schema !== "object") {
		return { valid: true, errors: [] };
	}

	const errors: string[] = [];
	const required = Array.isArray(schema.required) ? schema.required : [];
	const properties = (schema.properties || {}) as Record<string, any>;

	// 1. Required fields
	for (const reqField of required) {
		const val = args[reqField];
		if (val === undefined || val === null || val === "") {
			errors.push(`Missing required parameter: '${reqField}'`);
		}
	}

	// 2. Types, enums, and rejection of unknown parameters (strict closed schema)
	for (const [key, val] of Object.entries(args)) {
		if (val === undefined) continue;
		const propDef = properties[key];
		if (!propDef) {
			errors.push(`Unknown parameter '${key}' is not permitted for this tool`);
			continue;
		}

		if (propDef.type) {
			switch (propDef.type) {
				case "string":
					if (typeof val !== "string") {
						errors.push(`Parameter '${key}' must be a string, got ${typeof val}`);
					}
					break;
				case "number":
					if (typeof val !== "number" || isNaN(val)) {
						errors.push(`Parameter '${key}' must be a number, got ${typeof val}`);
					}
					break;
				case "boolean":
					if (typeof val !== "boolean") {
						errors.push(`Parameter '${key}' must be a boolean, got ${typeof val}`);
					}
					break;
				case "array":
					if (!Array.isArray(val)) {
						errors.push(`Parameter '${key}' must be an array, got ${typeof val}`);
					} else if (propDef.items?.type) {
						const itemType = propDef.items.type;
						for (let i = 0; i < val.length; i++) {
							if (typeof val[i] !== itemType) {
								errors.push(`Parameter '${key}[${i}]' must be a ${itemType}, got ${typeof val[i]}`);
							}
						}
					}
					break;
				case "object":
					if (typeof val !== "object" || val === null || Array.isArray(val)) {
						errors.push(`Parameter '${key}' must be an object`);
					}
					break;
			}
		}

		if (Array.isArray(propDef.enum) && !propDef.enum.includes(val)) {
			errors.push(`Parameter '${key}' must be one of: [${propDef.enum.join(", ")}], got '${val}'`);
		}
	}

	return {
		valid: errors.length === 0,
		errors,
	};
}

function sendResponse(response: JsonRpcResponse): void {
	stdout.write(JSON.stringify(response) + "\n");
}

export async function handleMcpMethod(method: string, params: Record<string, unknown> | undefined): Promise<unknown> {
	switch (method) {
		case "initialize":
			return {
				protocolVersion: "2024-11-05",
				capabilities: {
					tools: {},
					logging: {},
				},
				serverInfo: {
					name: "idu-cross-cli",
					version: readPackageVersion(),
				},
			};

		case "notifications/initialized":
			return null;

		case "tools/list":
			// A worker gets an empty catalogue. Not a filtered subset, and not an
			// error: the server answers normally, it simply offers nothing.
			return { tools: isWorkerProcess() ? [] : getActiveMcpTools() };

		case "tools/call": {
			const rawName = String(params?.name || "");
			const rawArgs = (params?.arguments || {}) as Record<string, unknown>;

			// tools/list is advisory. A client that cached the orchestrator's
			// catalogue can still name a tool by hand, so the call itself is
			// refused rather than merely unlisted.
			if (isWorkerProcess()) {
				return {
					isError: true,
					content: [{ type: "text", text: WORKER_HIDDEN_TOOL_ERROR }],
				};
			}

			const activeTools = getActiveMcpTools();
			const resolved = resolveToolInvocation(rawName, rawArgs);
			if (resolved.error) {
				return {
					isError: true,
					content: [{ type: "text", text: resolved.error }],
				};
			}

			const tool = activeTools.find((t) => t.name === resolved.toolName);
			if (!tool) {
				return {
					isError: true,
					content: [{ type: "text", text: `Unknown tool: '${rawName}'` }],
				};
			}

			const validation = validateToolInput(tool.inputSchema, resolved.args);
			if (!validation.valid) {
				const label =
					resolved.legacyAliasUsed && rawName !== resolved.toolName
						? `'${rawName}' (canonical '${resolved.toolName}')`
						: `'${resolved.toolName}'`;
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Schema validation failed for tool ${label}:\n- ${validation.errors.join("\n- ")}`,
						},
					],
				};
			}

			const handler = TOOL_HANDLERS[resolved.toolName] ?? EXPERIMENTAL_TOOL_HANDLERS[resolved.toolName];
			if (!handler) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Tool '${resolved.toolName}' is registered but has no handler (server defect).`,
						},
					],
				};
			}
			return handler(resolved.args);
		}

		default:
			throw {
				code: -32601,
				message: `Method not found: ${method}`,
			};
	}
}

export function runMcpServer(): void {
	let buffer = "";
	stdin.setEncoding("utf8");

	setWorkerNotificationSink((params) => {
		stdout.write(
			JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/message",
				params,
			}) + "\n",
		);
	});

	stdin.on("end", () => {
		stopAllRunWatchers();
		setWorkerNotificationSink(null);
	});

	stdin.on("data", async (chunk: string) => {
		buffer += chunk;
		let newlineIndex = buffer.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = buffer.slice(0, newlineIndex).trim();
			buffer = buffer.slice(newlineIndex + 1);
			if (line) {
				let req: JsonRpcRequest | null | undefined;
				try {
					req = JSON.parse(line) as JsonRpcRequest | null;
				} catch {
					sendResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
				}
				// The client's answer to a request of ours has no method, and needs no reply.
				const isAnswer = typeof req === "object" && req !== null && !("method" in req) && ("result" in req || "error" in req);
				if (req !== undefined && !isAnswer) {
					if (typeof req?.method !== "string" || !req.method) {
						sendResponse({ jsonrpc: "2.0", id: req?.id ?? null, error: { code: -32600, message: "Invalid Request" } });
					} else {
						try {
							const result = await handleMcpMethod(req.method, req.params);
							if (req.id !== undefined) {
								sendResponse({ jsonrpc: "2.0", id: req.id, result });
							}
						} catch (err: unknown) {
							const error =
								typeof err === "object" && err !== null && "code" in err
									? (err as { code: number; message: string })
									: { code: -32000, message: err instanceof Error ? err.message : String(err) };
							if (req.id !== undefined) {
								sendResponse({ jsonrpc: "2.0", id: req.id, error });
							}
						}
					}
				}
			}
			newlineIndex = buffer.indexOf("\n");
		}
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	runMcpServer();
}
