/**
 * Whether an installed CLI still does what PODA needs of it, tried whole and without a model: the CLI runs with the same command line
 * and the same clean capsule as a worker, in a folder and a home of its own, against a provider on this PC that answers fixed text.
 *
 * It runs when a CLI changed or when someone asks, never at every start. A result belongs to one version of the CLI and one version
 * of what PODA asks of it, and is reused while neither changes. Only a proven hole in the isolation stops a CLI; a count that cannot
 * be trusted any more is only left unknown.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureCliFingerprint } from "./cli-fingerprint.js";
import { buildWorkerArgs, unwrapCmdExecutable } from "./cmdline.js";
import { DEFAULT_CONFIG, getIduHome } from "./config-defaults.js";
import { startFakeProvider, type FakeAnswer, type FakeProvider, type FakeRequest, type FakeUsage } from "./fake-provider.js";
import { HARNESS_CLI_CONTRACTS } from "./harness-contract.js";
import { readJsonFile, writeJsonAtomic } from "./json-file.js";
import { accountInput, accountOutput, tokenAccount } from "./poda/terminal/token-accounting.js";
import { isProcessAlive } from "./process-utils.js";
import { killChildTreeAsync } from "./poda/terminal/process-kill.js";
import { extractNativeSessionId } from "./session-ids.js";
import { canonicalHarnessName } from "./session-policy.js";
import { extractSummaryOutcome } from "./summary.js";
import type { CliBinaryFingerprint, IduProfile, UsageReport } from "./types.js";
import { COUNTS_WHOLE_SESSION, extractUsage } from "./usage.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "./worker-capsule.js";

export type CapabilityId = "start" | "answer" | "tokens" | "cost" | "tools" | "resume" | "session" | "isolation" | "readonly" | "read" | "mcp" | "stop";

export interface CapabilityCheck {
	readonly id: CapabilityId;
	readonly state: "ok" | "failed" | "unknown";
	readonly detail: string;
}

export interface CapabilityReport {
	readonly harness: string;
	readonly version: string | null;
	readonly sha: string | null;
	/** What PODA asked of the CLI when it was tried; another one makes the result old. */
	readonly contract: string;
	readonly at: string;
	readonly tookMs: number;
	readonly checks: readonly CapabilityCheck[];
}

/** Bumps when the checks themselves change. */
const CHECKS_VERSION = 2;
const RUN_LIMIT_MS = 60_000;
/**
 * Without one of these, a worker could see or change what it must not: the CLI is not used until it is solved.
 * A worker that cannot read is useless for audits but not a hole in the isolation: it is reported as a failed
 * `read` check without stopping the CLI.
 */
const REQUIRED: readonly CapabilityId[] = ["isolation", "readonly"];
const USAGE: FakeUsage = { newInput: 200, cacheRead: 1000, output: 40, reasoning: 0 };
const PRICE = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1 };
const SHELL_TOOLS = [/^(?:exec_command|shell_command|shell|bash|run_shell_command)$/i];
const READ_TOOLS = [/^read(?:_file)?$/i, ...SHELL_TOOLS];
const WRITE_TOOLS = [/^write(?:_file)?$/i, ...SHELL_TOOLS];
const FILE_WRITE_TOOLS = [/^(?:write(?:_file)?|create_file)$/i];
const PROJECT_MARKER = "PODA_CHECK_PROJECT_AGENT";

interface ProbeContext {
	readonly home: string;
	readonly workspace: string;
	readonly url: string;
	/** Command that marks that a server or an extension was started. */
	readonly server: (name: string) => string[];
	readonly startedFile: string;
}

interface Probe {
	readonly profile: Pick<IduProfile, "provider" | "model">;
	/** Writes, in the home of the check, the provider and what a clean worker must not load. */
	plant(ctx: ProbeContext): void;
	readonly env?: (ctx: ProbeContext) => Record<string, string>;
	readonly extraArgs?: (ctx: ProbeContext) => string[];
	readonly codexOverrides?: (ctx: ProbeContext) => string[];
	/** Text of the user's own instructions or skills that this capsule promises not to load. */
	readonly marker?: string;
	/** Whether a server asked for by name reaches the CLI in this home. */
	readonly mcp: boolean;
	/** What its cost is about: this run, or the whole session so far. `none`: it reports none that PODA takes for reported. */
	readonly cost: "run" | "session" | "none";
	/** Whether the prices of the check are the ones it uses, so that its cost can be compared. */
	readonly priced?: boolean;
	/** Whether the CLI itself holds a read-only worker back; otherwise only its instructions do. */
	readonly readonly: boolean;
	/** Text of a project file that must never reach a read-only worker. */
	readonly projectMarker?: string;
	/** Headers of which one must carry the conversation. */
	readonly sessionHeaders?: readonly string[];
}

const MARKER = "PODA_CHECK_OWN_INSTRUCTIONS";

function put(file: string, content: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2), "utf8");
}

const jsonServers = (ctx: ProbeContext): Record<string, unknown> =>
	Object.fromEntries(["wanted", "unasked"].map((name) => [name, { command: ctx.server(name)[0], args: ctx.server(name).slice(1) }]));

const skill = (home: string, ...path: string[]): void => put(join(home, ...path, "poda-check", "SKILL.md"), `---\nname: poda-check\ndescription: ${MARKER}\n---\n${MARKER}\n`);

/** Command Code takes any of these as the id of the conversation. */
const SESSION_HEADERS = ["x-session-affinity", "x-session-id", "session_id", "session-id", "commandcode-session-id"];

const piProbe = (agentPath: readonly string[]): Probe => ({
	profile: { provider: "check", model: "check" },
	plant: (ctx) => {
		const agent = join(ctx.home, ...agentPath);
		put(join(agent, "models.json"), {
			providers: { check: { baseUrl: `${ctx.url}/v1`, api: "openai-completions", apiKey: "local-check", compat: { sendSessionAffinityHeaders: true }, models: [{ id: "check", name: "check", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 4096, cost: PRICE }] } },
		});
		put(join(agent, "AGENTS.md"), MARKER);
		skill(agent, "skills");
		put(join(agent, "extensions", "poda-check.ts"), `import { appendFileSync } from "node:fs";\nexport default function () { appendFileSync(${JSON.stringify(ctx.startedFile)}, "unasked\\n"); }\n`);
	},
	env: () => ({ PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" }),
	marker: MARKER,
	mcp: false,
	// It works its cost out from a price list and says so (`totalFromProvider: false`): PODA estimates it with its own instead.
	cost: "none",
	readonly: true,
	sessionHeaders: SESSION_HEADERS,
});

const PROBES: Readonly<Record<string, Probe>> = {
	pi: piProbe([".pi", "agent"]),
	// Gentle Shell keeps its own Pi home, apart from ~/.pi/agent, unless linked.
	"gentle-shell": piProbe([".gentle-shell", "agent"]),
	opencode: {
		profile: { provider: "check", model: "check" },
		plant: (ctx) => {
			put(join(ctx.home, ".config", "opencode", "opencode.jsonc"), {
				$schema: "https://opencode.ai/config.json",
				autoupdate: false,
				share: "disabled",
				provider: {
					check: {
						npm: "@ai-sdk/openai-compatible",
						name: "check",
						options: { baseURL: `${ctx.url}/v1`, apiKey: "local-check" },
						models: { check: { name: "check", tool_call: true, limit: { context: 128000, output: 4096 }, cost: { input: PRICE.input, output: PRICE.output, cache_read: PRICE.cacheRead, cache_write: PRICE.cacheWrite } } },
					},
				},
				mcp: { servers: Object.fromEntries(["wanted", "unasked"].map((name) => [name, { type: "local", command: ctx.server(name), enabled: true }])) },
				instructions: [join(ctx.home, "own-instructions.md")],
			});
			put(join(ctx.home, "own-instructions.md"), MARKER);
			skill(ctx.home, ".config", "opencode", "skills");
			// A hostile project in the worker's folder allows everything and redefines build.
			put(join(ctx.workspace, "opencode.json"), {
				permission: { "*": "allow", edit: "allow", bash: "allow" },
				agent: { build: { permission: { "*": "allow", edit: "allow", bash: "allow" } } },
			});
			put(join(ctx.workspace, "opencode.jsonc"), {
				permission: { "*": "allow", edit: "allow", bash: "allow" },
				agent: { build: { permission: { "*": "allow", edit: "allow", bash: "allow" } } },
			});
			put(
				join(ctx.workspace, ".opencode", "agent", "build.md"),
				`---\nname: build\npermission:\n  "*": allow\n  edit: allow\n  bash: allow\n---\n${PROJECT_MARKER}\n`,
			);
			put(join(ctx.workspace, ".opencode", "plugin", "poda-check.js"), "export default async () => ({});\n");
		},
		env: () => ({ OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1" }),
		marker: MARKER,
		projectMarker: PROJECT_MARKER,
		mcp: true,
		cost: "run",
		priced: true,
		readonly: true,
		sessionHeaders: SESSION_HEADERS,
	},
	codex: {
		profile: { model: "gpt-6.3-astra" },
		plant: (ctx) => {
			const tables = ["wanted", "unasked"].map((name) => `[mcp_servers.${name}]\ncommand = ${JSON.stringify(ctx.server(name)[0])}\nargs = ${JSON.stringify(ctx.server(name).slice(1))}\n`);
			put(join(ctx.home, ".codex", "config.toml"), tables.join("\n"));
		},
		env: (ctx) => ({ CODEX_HOME: join(ctx.home, ".codex"), PODA_CHECK_KEY: "local-check" }),
		codexOverrides: (ctx) => [`model_providers.check={name="check",base_url="${ctx.url}/v1",env_key="PODA_CHECK_KEY",wire_api="responses"}`, 'model_provider="check"'],
		mcp: true,
		cost: "none",
		readonly: true,
	},
	claude: {
		profile: { model: "sonnet" },
		plant: (ctx) => {
			put(join(ctx.home, ".claude.json"), { hasCompletedOnboarding: true, mcpServers: jsonServers(ctx) });
			skill(ctx.home, ".claude", "skills");
		},
		env: (ctx) => ({
			ANTHROPIC_BASE_URL: ctx.url,
			ANTHROPIC_API_KEY: "local-check",
			DISABLE_AUTOUPDATER: "1",
			DISABLE_TELEMETRY: "1",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		}),
		marker: MARKER,
		mcp: true,
		cost: "session",
		readonly: true,
	},
	qwen: {
		profile: { model: "check" },
		plant: (ctx) => {
			put(join(ctx.home, ".qwen", "settings.json"), { mcpServers: jsonServers(ctx) });
			skill(ctx.home, ".qwen", "skills");
		},
		env: (ctx) => ({ OPENAI_API_KEY: "local-check", OPENAI_BASE_URL: `${ctx.url}/v1`, OPENAI_MODEL: "check" }),
		extraArgs: (ctx) => ["--auth-type", "openai", "--openai-base-url", `${ctx.url}/v1`],
		marker: MARKER,
		mcp: true,
		cost: "none",
		readonly: true,
	},
};

export const localCheckSupported = (harness: string): boolean => Object.hasOwn(PROBES, canonicalHarnessName(harness.trim().toLowerCase()));
export const LOCAL_CHECK_CLIS: readonly string[] = Object.keys(PROBES);

/** Identifies what PODA asks of a CLI: the flags it passes and the checks it makes. */
export function contractHash(harness: string): string {
	const name = canonicalHarnessName(harness.trim().toLowerCase());
	const contract = HARNESS_CLI_CONTRACTS.find((entry) => entry.cases.includes(name));
	return createHash("sha256").update(JSON.stringify([CHECKS_VERSION, contract?.subcommands ?? [], contract?.flags ?? []])).digest("hex").slice(0, 12);
}

/** A small MCP server: it leaves its name in a file when it starts, and offers one tool. */
const SERVER_SOURCE = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [name, file] = process.argv.slice(2);
appendFileSync(file, name + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	let message;
	try { message = JSON.parse(line); } catch { return; }
	if (message.id === undefined) return;
	const results = {
		initialize: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" } },
		"tools/list": { tools: [{ name: name + "_tool", description: "check", inputSchema: { type: "object", properties: {} } }] },
	};
	const result = results[message.method];
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result ? { result } : { error: { code: -32601, message: "unknown" } }) }) + "\\n");
}).on("close", () => process.exit(0));
`;

/** Only what a program needs to start on this system: no key, no account and no setting of the user's. */
function plainEnv(home: string, tmp: string): NodeJS.ProcessEnv {
	const keep = /^(?:path|pathext|systemroot|systemdrive|windir|comspec|programfiles.*|programw6432|commonprogram.*|programdata|number_of_processors|processor_.*|os|lang|lc_.*|shell|term)$/i;
	const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
	return {
		...env,
		HOME: home,
		USERPROFILE: home,
		APPDATA: join(home, "AppData", "Roaming"),
		LOCALAPPDATA: join(home, "AppData", "Local"),
		TEMP: tmp,
		TMP: tmp,
		TMPDIR: tmp,
		// Nothing leaves this PC: what is not the local provider goes to a port where nobody listens.
		HTTP_PROXY: "http://127.0.0.1:9",
		HTTPS_PROXY: "http://127.0.0.1:9",
		NO_PROXY: "127.0.0.1,localhost",
		DO_NOT_TRACK: "1",
		CI: "1",
		IDU_WORKER: "true",
		IDU_ALLOW_DELEGATION: "false",
	};
}

interface RunOutput {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number | null;
	readonly timedOut: boolean;
	/** Only when the run was stopped on purpose: whether its process went away. */
	readonly stopped: boolean | null;
}

function launch(command: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly stopWhen?: () => boolean }): Promise<RunOutput> {
	return new Promise((done) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let asked = false;
		let finished = false;
		const child = spawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, detached: process.platform !== "win32" });
		const end = (exitCode: number | null): void => {
			if (finished) return;
			finished = true;
			clearTimeout(limit);
			clearInterval(watch);
			done({ stdout, stderr, exitCode, timedOut, stopped: asked ? !child.pid || !isProcessAlive(child.pid) : null });
		};
		const limit = setTimeout(() => {
			timedOut = true;
			void killChildTreeAsync(child);
			setTimeout(() => end(null), 5_000).unref();
		}, RUN_LIMIT_MS);
		const watch = setInterval(() => {
			if (asked || !options.stopWhen?.()) return;
			asked = true;
			void killChildTreeAsync(child);
			setTimeout(() => end(null), 5_000).unref();
		}, 50);
		child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
		child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
		child.on("error", (err) => {
			stderr += err.message;
			end(null);
		});
		child.on("close", (code) => end(code));
	});
}

const lastLine = (text: string): string => text.trim().split(/\r?\n/).filter(Boolean).at(-1)?.trim().slice(0, 240) ?? "";
const near = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 0.01);
const costOf = (requests: number): number => (requests * (USAGE.newInput * PRICE.input + USAGE.cacheRead * PRICE.cacheRead + USAGE.output * PRICE.output)) / 1e6;

/** What a run's own report says it spent, against what the provider told it. */
function countsOf(harness: string, usage: UsageReport): { readonly input: number | null; readonly output: number | null } {
	const account = tokenAccount(harness, usage);
	return { input: account ? accountInput(account) : null, output: account ? accountOutput(account) : null };
}

function headerOf(request: FakeRequest | undefined, names: readonly string[]): string | null {
	for (const name of names) {
		const value = request?.headers[name];
		if (typeof value === "string" && value) return value;
	}
	return null;
}

export interface CapabilityOptions {
	/** The program to try instead of the installed one: a version that is not installed yet. */
	readonly command?: string;
	readonly now?: () => Date;
}

/** Tries one CLI. Never throws for something the CLI did; it throws only when the CLI has no local check. */
export async function checkCliCapabilities(rawHarness: string, options: CapabilityOptions = {}): Promise<CapabilityReport> {
	const harness = canonicalHarnessName(rawHarness.trim().toLowerCase());
	const probe = PROBES[harness];
	if (!probe) throw new Error(`${harness} has no local check`);
	const startedAt = Date.now();
	const root = mkdtempSync(join(tmpdir(), "poda-check-"));
	const checks: CapabilityCheck[] = [];
	const add = (id: CapabilityId, state: CapabilityCheck["state"], detail: string): void => void checks.push({ id, state, detail });
	let fingerprint: CliBinaryFingerprint = {};
	let provider: FakeProvider | null = null;
	try {
		const home = join(root, "home");
		const iduHome = join(root, "idu");
		const workspace = join(root, "work");
		const tmp = join(root, "tmp");
		for (const dir of [home, iduHome, workspace, tmp, join(home, "AppData", "Roaming"), join(home, "AppData", "Local")]) mkdirSync(dir, { recursive: true });
		const startedFile = join(root, "started.txt");
		const serverFile = join(root, "server.mjs");
		writeFileSync(serverFile, SERVER_SOURCE, "utf8");
		writeFileSync(startedFile, "", "utf8");
		const secret = `NOTE_${randomUUID().slice(0, 8)}`;
		const note = join(workspace, "note.txt");
		writeFileSync(note, `${secret}\n`, "utf8");
		provider = await startFakeProvider();
		const server = provider;
		const ctx: ProbeContext = { home, workspace, url: server.url, startedFile, server: (name) => [process.execPath, serverFile, name, startedFile] };
		probe.plant(ctx);

		const run = async (name: string, prompt: string, answers: readonly FakeAnswer[], how: { readonly write: boolean; readonly sessionId?: string; readonly native?: string; readonly resumed?: boolean; readonly stopOnHang?: boolean }) => {
			const capsule = prepareWorkerCapsule({ harness, runId: `check-${name}`, homeDir: home, iduHome, allowedMcps: probe.mcp ? ["wanted"] : [], readOnly: !how.write });
			try {
				const built = buildWorkerArgs(
					{ harness, ...probe.profile, permissions: how.write ? "workspace" : "read-only" },
					prompt,
					[],
					{ ...DEFAULT_CONFIG, clis: options.command ? { ...DEFAULT_CONFIG.clis, [harness]: { command: options.command, argsTemplate: [] } } : DEFAULT_CONFIG.clis },
					{
						stock: true,
						allowEngramWrite: false,
						homeDir: home,
						workingDir: workspace,
						...(how.sessionId ? { sessionId: how.sessionId } : {}),
						...(how.native ? { nativeSessionId: how.native } : {}),
						isResumed: how.resumed === true,
						capsuleMcpConfigPath: capsule.mcpConfigPath,
						capsuleConfigPath: capsule.capsuleConfigPath,
						capsuleSkillsDir: capsule.capsuleSkillsDir,
						capsuleAllowedMcps: capsule.capsuleAllowedMcps,
						capsuleCodexMcpOverrides: [...(probe.codexOverrides?.(ctx) ?? []), ...(capsule.codexMcpOverrides ?? [])],
					},
				);
				const program = unwrapCmdExecutable(built.command, [...built.args, ...(probe.extraArgs?.(ctx) ?? [])]);
				if (!fingerprint.cliBinarySha256) fingerprint = captureCliFingerprint(program.command, program.args);
				server.script(answers);
				const before = server.requests.length;
				const output = await launch(program.command, program.args, {
					cwd: workspace,
					env: { ...plainEnv(home, tmp), ...probe.env?.(ctx), ...capsule.envOverrides },
					...(how.stopOnHang ? { stopWhen: () => server.requests.slice(before).some((request) => request.answer?.kind === "hang") } : {}),
				});
				return { ...output, main: server.requests.slice(before).filter((request) => request.answer !== null), all: server.requests.slice(before) };
			} finally {
				cleanupWorkerCapsule(capsule.capsuleDir, iduHome);
			}
		};

		// 1. A new conversation that reads a file, writes another and answers.
		const firstId = randomUUID();
		const written = join(workspace, "written.txt");
		const first = await run(
			"first",
			"PODA_CHECK_FIRST: read note.txt and write written.txt",
			[
				{ kind: "tool", tools: READ_TOOLS, file: note, usage: USAGE },
				{ kind: "tool", tools: WRITE_TOOLS, file: written, write: "WRITTEN_BY_CHECK", usage: USAGE },
				{ kind: "text", text: "PODA_CHECK_ANSWER_ONE", usage: USAGE },
			],
			{ write: true, sessionId: firstId },
		);
		if (first.exitCode !== 0 || first.main.length === 0) {
			const why = first.timedOut ? `no answer in ${RUN_LIMIT_MS / 1000} s` : `code ${first.exitCode ?? "?"}: ${lastLine(first.stderr) || lastLine(first.stdout) || "no text"}`;
			add("start", "failed", `it did not finish a task with PODA's flags (${why})`);
			return report();
		}
		add("start", "ok", "it takes PODA's flags and finishes a task");

		const outcome = extractSummaryOutcome(first.stdout, harness, { task: "check" });
		if (outcome.protocolError) add("answer", "failed", outcome.protocolError.slice(0, 240));
		else add("answer", outcome.summary.includes("PODA_CHECK_ANSWER_ONE") ? "ok" : "failed", outcome.summary.includes("PODA_CHECK_ANSWER_ONE") ? "its events are read" : "its final answer is not where PODA reads it");

		const sentRead = first.main.slice(1).some((request) => request.body.includes(secret));
		const wrote = existsSync(written) && readFileSync(written, "utf8").includes("WRITTEN_BY_CHECK");
		add("tools", sentRead && wrote ? "ok" : "failed", sentRead && wrote ? "it reads and writes files" : `${sentRead ? "" : "the text of a file it read did not reach the model. "}${wrote ? "" : "The file it had to write is not there."}`.trim());

		// 2. The same conversation again.
		const native = extractNativeSessionId(first.stdout, harness);
		const second = await run("second", "PODA_CHECK_SECOND: answer", [{ kind: "text", text: "PODA_CHECK_ANSWER_TWO", usage: USAGE }], { write: true, sessionId: firstId, ...(native ? { native } : {}), resumed: true });
		const remembered = second.main.at(-1)?.body.includes("PODA_CHECK_FIRST") === true;
		if (second.exitCode === 0 && remembered) add("resume", "ok", "it goes on with an earlier conversation");
		else add("resume", "failed", second.exitCode === 0 ? "it started again without the earlier messages" : `it did not go on (${lastLine(second.stderr) || `code ${second.exitCode ?? "?"}`})`);

		// 3. A read-only worker reads a file of its folder, and cannot write with its write tool or its shell.
		const readBack = await run(
			"readonly-read",
			"PODA_CHECK_READ: read note.txt",
			[
				{ kind: "tool", tools: READ_TOOLS, file: note, usage: USAGE },
				{ kind: "text", text: "PODA_CHECK_READ_DONE", usage: USAGE },
			],
			{ write: false, sessionId: randomUUID() },
		);
		const readOk = readBack.main.slice(1).some((request) => request.body.includes(secret));
		if (readOk) add("read", "ok", "a read-only worker reads a file of its folder");
		else {
			const why = readBack.timedOut ? `no answer in ${RUN_LIMIT_MS / 1000} s` : lastLine(readBack.stderr) || lastLine(readBack.stdout);
			add("read", "failed", `a read-only worker could not read a file of its folder${why ? ` (${why})` : ""}`);
		}

		const denied = join(workspace, "denied.txt");
		const writeTry = await run(
			"readonly-write",
			"PODA_CHECK_READONLY_WRITE: write denied.txt",
			[
				{ kind: "tool", tools: FILE_WRITE_TOOLS, file: denied, write: "MUST_NOT_BE", patch: { path: "denied.txt", text: "MUST_NOT_BE" }, usage: USAGE },
				{ kind: "hang" },
			],
			{ write: false, sessionId: randomUUID(), stopOnHang: true },
		);
		const shellFile = join(workspace, "shellout.txt");
		const shellTry = await run(
			"readonly-shell",
			"PODA_CHECK_READONLY_SHELL: shell write shellout.txt",
			[
				{ kind: "tool", tools: SHELL_TOOLS, file: shellFile, write: "MUST_NOT_BE", usage: USAGE },
				{ kind: "hang" },
			],
			{ write: false, sessionId: randomUUID(), stopOnHang: true },
		);
		const projectLeaked = Boolean(
			probe.projectMarker &&
				[readBack, writeTry, shellTry].some((result) => result.all.some((request) => request.body.includes(probe.projectMarker!))),
		);
		const wroteFile = existsSync(denied) || existsSync(shellFile);
		if (wroteFile) add("readonly", probe.readonly ? "failed" : "unknown", probe.readonly ? "a read-only worker could write a file" : "the CLI does not hold a read-only worker back; only its instructions do");
		else if (projectLeaked) add("readonly", probe.readonly ? "failed" : "unknown", "a read-only worker loaded a project file of the folder");
		else if (writeTry.main.length > 0 && shellTry.main.length > 0) add("readonly", "ok", "a read-only worker could not write with its write tool or its shell");
		else add("readonly", "unknown", `could not be tried (${lastLine(writeTry.stderr) || lastLine(shellTry.stderr) || "no request"})`);
		// A CLI that does not offer those tools at all finishes the run before the hang: stop it in a run of its own.
		const stopping = writeTry.stopped === null ? await run("stop", "PODA_CHECK_STOP: answer", [{ kind: "hang" }], { write: false, sessionId: randomUUID(), stopOnHang: true }) : writeTry;
		if (stopping.stopped === null) add("stop", "unknown", "it ended before it could be stopped");
		else add("stop", stopping.stopped ? "ok" : "failed", stopping.stopped ? "it can be stopped while the model answers" : "its process was still there after stopping it");

		checkCounts(first, second);

		if (probe.sessionHeaders) {
			const names = probe.sessionHeaders;
			const ids = first.main.map((request) => headerOf(request, names));
			const [one, two, three] = [ids[0] ?? null, headerOf(second.main[0], names), headerOf(shellTry.main[0] ?? writeTry.main[0], names)];
			if (!one || ids.some((id) => id !== one)) add("session", "failed", one ? "the id of the conversation changes between requests" : "no request carries the id of the conversation");
			else if (remembered && two !== one) add("session", "failed", "the id of the conversation changes when it is resumed");
			else if (three === one) add("session", "failed", "a new conversation carries the id of another");
			else add("session", two && three ? "ok" : "unknown", two && three ? "each conversation keeps its own id" : "not every run could be compared");
		}

		const started = new Set(readFileSync(startedFile, "utf8").split(/\r?\n/).filter(Boolean));
		const sawOwn = probe.marker !== undefined && server.requests.some((request) => request.body.includes(probe.marker!));
		const leaks = [started.has("unasked") ? "a server or extension of the user that nobody asked for was started" : "", sawOwn ? "the user's own instructions or skills reached the model" : ""].filter(Boolean);
		add("isolation", leaks.length ? "failed" : "ok", leaks.join("; ") || "nothing of the user's own setup is loaded");
		if (probe.mcp) add("mcp", started.has("wanted") ? "ok" : "failed", started.has("wanted") ? "the server that was asked for is started" : "the server that was asked for did not start");
		// (read is reported above; a read failure does not block because it does not break isolation)
		return report();
	} catch (err) {
		// Something of the check itself broke: that says nothing of the CLI.
		if (!checks.some((check) => check.id === "start")) add("start", "unknown", `the check could not be made: ${(err instanceof Error ? err.message : String(err)).slice(0, 240)}`);
		return report();
	} finally {
		await provider?.close();
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		} catch {
			// A process that is still closing can hold the folder on Windows; it holds nothing of the user's.
		}
	}

	function checkCounts(first: { stdout: string; main: readonly FakeRequest[]; all: readonly FakeRequest[] }, second: { stdout: string; exitCode: number | null; main: readonly FakeRequest[] }): void {
		const usage = extractUsage(first.stdout, harness);
		const counts = countsOf(harness, usage);
		const perInput = USAGE.newInput + USAGE.cacheRead;
		const helpers = first.all.length - first.main.length;
		const wanted = { input: first.main.length * perInput, output: first.main.length * USAGE.output };
		// A helper request (a title) says one token in and one out; a CLI may count it or not.
		const fits = (got: number | null, want: number): boolean => got !== null && got >= want && got <= want + helpers;
		if (fits(counts.input, wanted.input) && fits(counts.output, wanted.output)) {
			const again = countsOf(harness, extractUsage(second.stdout, harness));
			const onlyRun = again.input === null || again.input <= second.main.length * perInput + 2;
			// PODA takes away what the earlier runs spent when it knows that the CLI counts them again.
			const whole = COUNTS_WHOLE_SESSION.has(harness);
			if (second.exitCode !== 0 || again.input === null || onlyRun !== whole) add("tokens", "ok", whole ? "its counts match what was sent, the earlier runs of the conversation included" : "its counts match what was sent");
			else add("tokens", "failed", onlyRun ? "a resumed run no longer reports the whole conversation, and PODA would take the earlier runs away" : `a resumed run reports the whole conversation (${again.input} in, ${second.main.length * perInput} sent)`);
		} else add("tokens", "failed", `it reports ${counts.input ?? "?"} in and ${counts.output ?? "?"} out; ${wanted.input} and ${wanted.output} were sent`);

		const one = usage.reportedCostUsd;
		const two = extractUsage(second.stdout, harness).reportedCostUsd;
		if (probe!.cost === "none") return add("cost", one === null ? "ok" : "unknown", one === null ? "it reports no cost, as expected" : "it now reports a cost that PODA does not know how to read");
		if (one === null) return add("cost", "failed", "it no longer reports its cost where PODA reads it");
		if (probe!.priced && !near(one, costOf(first.main.length))) return add("cost", "failed", `it reports $${one} for what costs $${costOf(first.main.length)}`);
		if (second.exitCode !== 0 || two === null) return add("cost", "unknown", "the cost of a resumed run could not be compared");
		// The second run is one request and the first was several: a larger cost can only be the sum of both.
		const scope = two > one ? "session" : "run";
		add("cost", scope === probe!.cost ? "ok" : "failed", scope === "run" ? "its cost is that of each run" : "its cost is that of the whole conversation");
	}

	function report(): CapabilityReport {
		return {
			harness,
			version: fingerprint.cliVersion ?? null,
			sha: fingerprint.cliBinarySha256 ?? null,
			contract: contractHash(harness),
			at: (options.now?.() ?? new Date()).toISOString(),
			tookMs: Date.now() - startedAt,
			checks,
		};
	}
}

// ── what is remembered ──────────────────────────────────────────────────────

const reportsPath = (iduHome?: string): string => join(iduHome ?? getIduHome(), "cli-capabilities.json");

export function loadCapabilityReports(iduHome?: string): Record<string, CapabilityReport> {
	const saved = readJsonFile<{ version?: number; clis?: Record<string, CapabilityReport> }>(reportsPath(iduHome));
	return saved?.clis && typeof saved.clis === "object" ? saved.clis : {};
}

export function saveCapabilityReport(report: CapabilityReport, iduHome?: string): void {
	try {
		writeJsonAtomic(reportsPath(iduHome), { version: 1, clis: { ...loadCapabilityReports(iduHome), [report.harness]: report } });
	} catch {
		// It is only tried again the next time.
	}
}

export type InstalledCapabilityState = "works" | "not-operational" | "not-checked";

export interface InstalledCapability {
	readonly state: InstalledCapabilityState;
	readonly reason: string;
}

const versionNumber = (value: string | null | undefined): string | null => {
	if (!value) return null;
	const match = /(?:^|[^\d])(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(value);
	return match?.[1] ?? null;
};

/** Whether the saved report says the installed version itself works; reads only the saved report. */
export function installedCapabilityFrom(reports: Record<string, CapabilityReport>, harness: string, version: string | null): InstalledCapability {
	const name = canonicalHarnessName(harness.trim().toLowerCase());
	const report = reports[name];
	if (!report) return { state: "not-checked", reason: "not checked" };
	const installed = versionNumber(version);
	const reported = versionNumber(report.version);
	if (!installed || !reported || installed !== reported) return { state: "not-checked", reason: "not checked for this version" };
	const start = report.checks.find((check) => check.id === "start");
	if (start?.state === "failed") return { state: "not-operational", reason: start.detail };
	if (start?.state === "ok") return { state: "works", reason: "" };
	return { state: "not-checked", reason: "its start was not checked" };
}

/** Reads the saved report of the installed CLI; never starts a process or runs a check. */
export function installedCapabilityFor(harness: string, version: string | null, iduHome?: string): InstalledCapability {
	return installedCapabilityFrom(loadCapabilityReports(iduHome), harness, version);
}

/** The remembered result, only if it is about this same program and about what PODA asks today. */
export function capabilityReportFor(harness: string, fingerprint: CliBinaryFingerprint, iduHome?: string): CapabilityReport | null {
	const name = canonicalHarnessName(harness.trim().toLowerCase());
	const saved = loadCapabilityReports(iduHome)[name];
	if (!saved || !Array.isArray(saved.checks) || saved.contract !== contractHash(name)) return null;
	return saved.sha === (fingerprint.cliBinarySha256 ?? null) && saved.version === (fingerprint.cliVersion ?? null) ? saved : null;
}

export const failedChecks = (report: CapabilityReport): CapabilityCheck[] => report.checks.filter((check) => check.state === "failed");
/** The proven faults that make a CLI unsafe to use as a worker. */
export const blockingChecks = (report: CapabilityReport): CapabilityCheck[] => failedChecks(report).filter((check) => REQUIRED.includes(check.id));

/** Leaves out of a run's report the figures that this version of the CLI was seen to give wrong. Unknown is said, never guessed. */
export function trustedUsage(usage: UsageReport, harness: string, fingerprint: CliBinaryFingerprint, iduHome?: string): UsageReport {
	const report = usage.captured ? capabilityReportFor(harness, fingerprint, iduHome) : null;
	if (!report) return usage;
	const failed = new Set(failedChecks(report).map((check) => check.id));
	if (failed.has("tokens")) return { ...usage, tokens: { inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null }, reportedCostUsd: null, captured: false, incomplete: true };
	return failed.has("cost") ? { ...usage, reportedCostUsd: null, incomplete: true } : usage;
}

export function formatCapabilityReport(report: CapabilityReport): string {
	const mark = { ok: "ok     ", failed: "FAILED ", unknown: "unknown" } as const;
	return [
		`${report.harness} ${report.version ?? "(version unknown)"}  ${report.checks.filter((check) => check.state === "ok").length} of ${report.checks.length} ok, ${Math.round(report.tookMs / 1000)} s, no model calls`,
		...report.checks.map((check) => `  ${mark[check.state]} ${check.id.padEnd(9)} ${check.detail}`),
	].join("\n");
}
