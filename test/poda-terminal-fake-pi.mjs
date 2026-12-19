// A stand-in for Pi in JSON mode: it prints a canned run. For the tests of the orchestrator only.
const scenario = process.env.FAKE_SCENARIO ?? "ok";
const args = process.argv.slice(2);
const at = args.indexOf("--session-id");
const session = at >= 0 ? args[at + 1] : "sin-sesion";
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const inventory = (data) => out({ type: "entry_appended", entry: { type: "custom", customType: "poda-inventory", data } });
const answer = (text, extra = {}) => out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 870, output: 3, cacheRead: 10, cacheWrite: 0, cost: { total: 0, totalFromProvider: false } }, stopReason: "stop", ...extra } });
out({ type: "session", version: 3, id: scenario === "wrongsession" ? "otra" : session });
if (scenario === "ok") {
	inventory({ tools: ["idu_do"], skills: 0, contextFiles: 0, clean: true });
	out({ type: "tool_execution_start", toolCallId: "c1", toolName: "idu_do", args: { agent: "explore-2", need: "algo" } });
	const seen = Object.keys(process.env).filter((name) => name.startsWith("PODA_") || name.startsWith("IDU_")).sort().map((name) => `${name}=${process.env[name]}`);
	answer(JSON.stringify({ env: seen, args }));
	out({ type: "agent_settled", aborted: false });
} else if (scenario === "dirty") {
	inventory({ tools: ["idu_do", "bash"], clean: false, problem: "herramientas: idu_do, bash" });
	answer("no debería servir");
	out({ type: "agent_settled", aborted: false });
} else if (scenario === "later") {
	inventory({ tools: ["idu_do"], skills: 0, contextFiles: 0, clean: true });
	out({ type: "entry_appended", entry: { type: "custom", customType: "poda-violation", data: { tools: ["idu_do"], problem: "el prompt del sistema cambió durante la sesión" } } });
	answer("tarde");
	out({ type: "agent_settled", aborted: false });
} else if (scenario === "noinventory") {
	answer("sin inventario");
	out({ type: "agent_settled", aborted: false });
} else if (scenario === "error") {
	inventory({ tools: ["idu_do"], skills: 0, contextFiles: 0, clean: true });
	out({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "401: credencial inválida" } });
	out({ type: "agent_settled", aborted: false });
} else if (scenario === "wrongsession") {
	inventory({ tools: ["idu_do"], skills: 0, contextFiles: 0, clean: true });
	answer("otra sesión");
	out({ type: "agent_settled", aborted: false });
}
