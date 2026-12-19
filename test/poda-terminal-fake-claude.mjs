// A stand-in for the Claude Code CLI: it prints a canned stream-json run. For the tests of the orchestrator only.
const scenario = process.env.FAKE_SCENARIO ?? "ok";
const args = process.argv.slice(2);
const at = Math.max(args.indexOf("--session-id"), args.indexOf("--resume"));
const session = at >= 0 ? args[at + 1] : "sin-sesion";
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const init = (extra = {}) => out({ type: "system", subtype: "init", tools: ["mcp__idu-pi__idu_do"], mcp_servers: [{ name: "idu-pi", status: "connected" }], slash_commands: [], skills: [], plugins: [{ name: "builtin-x", path: "builtin" }], ...extra });
const result = (text, extra = {}) => out({ type: "result", subtype: "success", is_error: false, result: text, session_id: session, usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 7 }, ...extra });
const sleep = (ms) => new Promise((resume) => setTimeout(resume, ms));
if (scenario === "ok") {
	init();
	out({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__idu-pi__idu_do", input: { action: "discover", query: "x" } }], usage: { input_tokens: 1, cache_creation_input_tokens: 4000, cache_read_input_tokens: 10 } } });
	const seen = Object.keys(process.env).filter((name) => name.toUpperCase().startsWith("IDU_")).sort();
	result(JSON.stringify({ idu: seen, mds: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, tools: args[args.indexOf("--tools") + 1], mcp: args[args.indexOf("--mcp-config") + 1], ok: args.includes("--strict-mcp-config") }));
} else if (scenario === "extra-tool") {
	init({ tools: ["mcp__idu-pi__idu_do", "Bash"] });
	await sleep(30_000);
	result("no debería llegar");
} else if (scenario === "user-plugin") {
	init({ plugins: [{ name: "mio", path: "C:/Users/yo/plugin" }], skills: ["una"] });
	await sleep(30_000);
} else if (scenario === "noinit") {
	result("sin inventario");
} else if (scenario === "result-first") {
	result("antes del inventario");
	init();
} else if (scenario === "two-results") {
	init();
	result("uno");
	out({ type: "result", subtype: "success", is_error: false, result: "dos" });
} else if (scenario === "nosession") {
	init();
	out({ type: "result", subtype: "success", is_error: false, result: "sin sesión" });
} else if (scenario === "exit1") {
	init();
	result("parece bien");
	process.exitCode = 1;
} else if (scenario === "othersession") {
	init();
	result("otra", { session_id: "otra-sesion" });
} else if (scenario === "garbage") {
	process.stdout.write("null\n[]\n\"texto\"\n{\"type\":\"assistant\",\"message\":{\"content\":\"texto\"}}\n{\"type\":\"assistant\",\"message\":null}\n");
	init();
	result("bien");
} else if (scenario === "error-result") {
	init();
	out({ type: "result", subtype: "error_during_execution", is_error: true, session_id: session, errors: ["falló algo concreto"] });
} else if (scenario === "huge") {
	init();
	process.stdout.write("a".repeat(5_000_000));
	await sleep(30_000);
} else if (scenario === "sleep") {
	init();
	await sleep(60_000);
	result("tarde");
}
