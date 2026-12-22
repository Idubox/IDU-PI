/**
 * What idu-pi needs from each harness CLI: the subcommands and flags that
 * `buildCommandLine` (src/cmdline.ts) passes. `idu-pi updates --preview`
 * checks a new version against this list before anyone updates.
 *
 * test/harness-contract.test.ts reads src/cmdline.ts and fails when a flag is
 * pushed there without being listed here, so the list cannot drift.
 */
export interface HarnessCliContract {
	/** `case` labels in src/cmdline.ts that build this harness's command line. */
	cases: string[];
	/** npm package that ships the CLI (null when it is not installed through npm). */
	npm: string | null;
	bin: string;
	/** Help invocations whose output must mention every flag (e.g. a subcommand's own help). */
	help: string[][];
	subcommands: string[];
	flags: string[];
}

const PI_FLAGS = [
	"--mode",
	"--tools",
	"--provider",
	"--model",
	"-e",
	"--mcp-config",
	"--no-mcp",
	"--no-extensions",
	"--no-skills",
	"--no-context-files",
	"--exclude-tools",
	"--fork",
	"--session",
	"--session-id",
	"-p",
];

export const HARNESS_CLI_CONTRACTS: HarnessCliContract[] = [
	{
		cases: ["claude", "claude-code"],
		npm: "@anthropic-ai/claude-code",
		bin: "claude",
		help: [["--help"]],
		subcommands: [],
		flags: [
			"--disable-slash-commands",
			"--disallowedTools",
			"--fork-session",
			"--mcp-config",
			"--model",
			"--output-format",
			"--permission-mode",
			"--resume",
			"--session-id",
			"--strict-mcp-config",
			"--verbose",
			"-p",
		],
	},
	{
		cases: ["opencode"],
		npm: "@opencode/cli",
		bin: "opencode",
		help: [["run", "--help"]],
		subcommands: ["run"],
		flags: ["--agent", "--auto", "--fork", "--format", "--model", "--session", "--standalone"],
	},
	{
		cases: ["codex"],
		npm: "@openai/codex",
		bin: "codex",
		help: [["exec", "--help"]],
		subcommands: ["exec", "fork", "resume"],
		flags: ["--dangerously-bypass-approvals-and-sandbox", "--ignore-user-config", "--json", "--skip-git-repo-check", "-c", "-m", "-s"],
	},
	{ cases: ["pi", "pi-cli"], npm: "@earendil-works/pi-coding-agent", bin: "pi", help: [["--help"]], subcommands: [], flags: PI_FLAGS },
	{ cases: ["gentle-shell"], npm: "gentle-pi", bin: "gentle-shell", help: [["--help"]], subcommands: [], flags: PI_FLAGS },
	{
		cases: ["commandcode", "cmdc"],
		npm: "command-code",
		bin: "cmdc",
		help: [["--help"]],
		subcommands: [],
		flags: [
			"--fork-session",
			"--no-auto-update",
			"--no-plugins",
			"--no-skills",
			"--output-format",
			"--safe-mode",
			"--session",
			"--skip-onboarding",
			"--yolo",
			"-m",
			"-p",
		],
	},
	{
		cases: ["qwen", "qwen-code"],
		npm: "@qwen-code/qwen-code",
		bin: "qwen",
		help: [["--help"]],
		subcommands: [],
		flags: ["--allowed-mcp-server-names", "--approval-mode", "--auth-type", "--exclude-tools", "--extensions", "--openai-base-url", "--session-id", "-m", "-o", "-p", "-r", "-y"],
	},
	{
		cases: ["mcode", "minimax-code"],
		npm: "@minimax-ai/code",
		bin: "mcode",
		help: [["exec", "--help"]],
		subcommands: ["exec"],
		flags: ["--config", "--model", "--output-format", "--permission", "--session"],
	},
	{
		cases: ["antigravity", "agy"],
		npm: null,
		bin: "agy",
		help: [["--help"]],
		subcommands: [],
		flags: ["--conversation", "--dangerously-skip-permissions", "--model", "--output-format", "-p"],
	},
	{ cases: ["kimi", "kimi-code"], npm: null, bin: "kimi", help: [["--help"]], subcommands: [], flags: ["--output-format", "--skills-dir", "-S", "-m", "-p"] },
];

export function contractForPackage(npm: string): HarnessCliContract | undefined {
	return HARNESS_CLI_CONTRACTS.find((c) => c.npm === npm);
}

/** True when a help text documents `flag` as an option (not as part of a longer flag). */
export function helpMentions(help: string, flag: string): boolean {
	const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(^|[\\s,\\[(|])${escaped}(?=[\\s,=\\]<)|.:]|$)`, "m").test(help);
}
