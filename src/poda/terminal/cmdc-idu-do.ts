import { PODA_DO_TOOL } from "./delegate-server.js";
import { createStdioMcpClient } from "./mcp-client.js";

interface CommandCodeToolContext {
	readonly input: Record<string, unknown>;
}

interface CommandCodeHookContext {
	readonly toolName?: string;
}

interface CommandCodeModApi {
	addTool(def: {
		readonly schema: {
			readonly name: string;
			readonly description: string;
			readonly input_schema: unknown;
		};
		run(ctx: CommandCodeToolContext): Promise<{ ok: true; content: Array<{ type: "text"; text: string }> } | { ok: false; error: string }>;
	}): void;
	setActiveTools(names: string[]): void;
	hooks(handlers: {
		onSessionStart?: () => void;
		beforeToolCall?: (ctx: CommandCodeHookContext) => { block?: boolean; additionalContext?: string } | void;
	}): void;
}

const ALLOWED_CMDC_TOOLS: ReadonlySet<string> = new Set(["idu_do", "search_tools"]);

function readPolicyEnv(): Record<string, string> {
	const raw = process.env.PODA_CMDC_POLICY;
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "string") out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * Command Code `--mod` extension that exposes PODA's `idu_do` tool, strips
 * Command Code's built-in/user tools via `setActiveTools(["idu_do"])`, and
 * blocks any unexpected non-PODA tool execution.
 */
export default function podaCommandCodeMod(cmd: CommandCodeModApi): void {
	const serverPath = process.env.PODA_CMDC_SERVER;
	if (!serverPath) throw new Error("PODA_CMDC_SERVER is required for commandcode idu_do mod");
	const nodePath = process.env.PODA_CMDC_NODE || process.execPath;
	const mcp = createStdioMcpClient({ nodePath, serverPath, policy: readPolicyEnv() });
	const cleanup = () => mcp.close();
	process.once("exit", cleanup);

	cmd.addTool({
		schema: {
			name: PODA_DO_TOOL.name,
			description: PODA_DO_TOOL.description,
			input_schema: PODA_DO_TOOL.inputSchema,
		},
		async run(ctx) {
			try {
				const result = await mcp.callTool(PODA_DO_TOOL.name, ctx.input ?? {});
				if (result.isError) return { ok: false, error: result.text || "idu_do error" };
				return { ok: true, content: [{ type: "text", text: result.text }] };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		},
	});

	cmd.hooks({
		onSessionStart() {
			cmd.setActiveTools([PODA_DO_TOOL.name]);
		},
		beforeToolCall(ctx) {
			if (ctx.toolName && !ALLOWED_CMDC_TOOLS.has(ctx.toolName)) {
				return {
					block: true,
					additionalContext: `Tool "${ctx.toolName}" is disabled in clean PODA session; use idu_do.`,
				};
			}
			return undefined;
		},
	});
}
