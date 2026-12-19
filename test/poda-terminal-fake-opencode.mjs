// A stand-in for opencode run --format json: prints a canned run. For the tests of the orchestrator only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
const scenario = process.env.FAKE_SCENARIO ?? "ok";
const args = process.argv.slice(2);
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const session = args.includes("--session") ? args[args.indexOf("--session") + 1] : "ses_nueva123";
const part = (extra) => ({ sessionID: session, ...extra });
if (scenario === "ok") {
	const config = JSON.parse(readFileSync(join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json"), "utf8"));
	out({ type: "step_start", sessionID: session, part: part({ type: "step-start" }) });
	out({ type: "tool_use", sessionID: session, part: part({ type: "tool", tool: "idu-pi_idu_do", state: { status: "completed" } }) });
	out({ type: "text", sessionID: session, part: part({ type: "text", text: JSON.stringify({ args, cwd: process.cwd(), tools: config.tools, mcp: Object.keys(config.mcp), env: config.mcp["idu-pi"].environment, instructions: config.instructions, disable: process.env.OPENCODE_DISABLE_CLAUDE_CODE, inherited: process.env.OPENCODE_CONFIG_CONTENT ?? null }) }) });
	out({ type: "step_finish", sessionID: session, part: part({ type: "step-finish", tokens: { input: 1500, output: 20, cache: { read: 100, write: 0 } }, cost: 0 }) });
} else if (scenario === "unknowntool") {
	out({ type: "tool_use", sessionID: session, part: { tool: "bash" } });
	out({ type: "text", sessionID: session, part: part({ type: "text", text: "hecho" }) });
} else if (scenario === "othersession") {
	out({ type: "text", sessionID: "ses_otra", part: { sessionID: "ses_otra", type: "text", text: "de otra" } });
} else if (scenario === "cut") {
	out({ type: "text", sessionID: session, part: part({ type: "text", text: "a medias" }) });
	out({ type: "step_finish", sessionID: session, part: part({ type: "step-finish", reason: "length", tokens: { input: 10, output: 1 } }) });
} else if (scenario === "othertool") {
	out({ type: "tool_use", sessionID: session, part: part({ type: "tool", tool: "bash", state: {} }) });
	out({ type: "text", sessionID: session, part: part({ type: "text", text: "hecho" }) });
} else if (scenario === "error") {
	out({ type: "error", sessionID: session, error: { name: "APIError", data: { message: "límite mensual alcanzado" } } });
	process.exitCode = 1;
}
