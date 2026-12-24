/**
 * PODA terminal — a one-line summary of the session and a guess of what the user will write next.
 *
 * A small separate call to Claude Code (haiku), clean: no tools, no MCP server, no settings, no memory, and no session saved, so it
 * appears nowhere in the history of the user. It reads only the last messages, with secrets redacted. It is a model, not PODA's
 * probabilistic decider, and it costs a little: it can be turned off with /sugerencias.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unwrapCmdExecutable } from "../../cmdline.js";
import { loadIduConfig } from "../../config.js";
import { redactSecretsInText } from "../../security-scan.js";
import { killChildTreeAsync, PodaLineBuffer } from "./process-kill.js";
import type { TokenAccount } from "./token-accounting.js";
import { readTurnUsage } from "./turn-usage.js";

export interface PodaInsight {
	readonly recap: string;
	readonly suggestion: string;
	readonly costUsd: number | null;
	/** What it spent, as Claude Code reports it. */
	readonly account?: TokenAccount | null;
}

export interface PodaInsightCall {
	cancel(): void;
	readonly done: Promise<PodaInsight | null>;
}

export interface PodaInsightPort {
	ask(history: readonly { readonly role: "user" | "assistant"; readonly text: string }[]): PodaInsightCall;
}

const MAX_MESSAGES = 6;
const MAX_MESSAGE_CHARS = 1_500;
const DEADLINE_MS = 60_000;

export function insightPrompt(history: readonly { readonly role: "user" | "assistant"; readonly text: string }[]): string {
	// Redacted first and cut after: a cut can leave half of a key that the redaction no longer recognises.
	const lines = history.slice(-MAX_MESSAGES).map((message) => `${message.role === "user" ? "USUARIO" : "ASISTENTE"}: ${redactSecretsInText(message.text).slice(0, MAX_MESSAGE_CHARS)}`);
	return [
		"Lee esta conversación entre un usuario y su asistente de programación.",
		"Responde SOLO con un objeto JSON, sin texto alrededor:",
		'{"resumen": "<en español, una frase de 12 palabras como máximo con lo que se ha hecho hasta ahora>", "siguiente": "<lo que el usuario probablemente escribirá a continuación, en su voz, 15 palabras como máximo>"}',
		"No inventes cosas que no estén en la conversación.",
		"",
		"<conversacion>",
		...lines,
		"</conversacion>",
	].join("\n");
}

/** The JSON of the answer, wherever it is in the text. Null when there is none. */
export function parseInsight(text: string): { readonly recap: string; readonly suggestion: string } | null {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const value = JSON.parse(text.slice(start, end + 1)) as { resumen?: unknown; siguiente?: unknown };
		const clean = (raw: unknown, max: number): string => (typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, max) : "");
		const recap = clean(value.resumen, 140);
		// A suggestion is something to say, never a command of the terminal.
		const suggestion = clean(value.siguiente, 160).replace(/^\/.*$/, "");
		return recap || suggestion ? { recap, suggestion } : null;
	} catch {
		return null;
	}
}

/** What the call spent, read from its result like any other of Claude Code. Null when it does not say. */
export function insightAccount(result: unknown): TokenAccount | null {
	try {
		const usage = readTurnUsage("claude", [JSON.stringify(result)]);
		return usage.everyone ?? usage.account;
	} catch {
		return null;
	}
}

export function claudeInsightArgs(prompt: string, mcpConfigPath: string): string[] {
	return [
		"-p", prompt,
		"--model", "haiku",
		"--tools", "",
		"--strict-mcp-config", "--mcp-config", mcpConfigPath,
		"--disable-slash-commands",
		"--setting-sources", "",
		"--no-session-persistence",
		"--output-format", "json",
	];
}

export function claudeInsightPort(): PodaInsightPort {
	return {
		ask: (history) => {
			let child: ReturnType<typeof spawn> | null = null;
			let cancelled = false;
			const done = new Promise<PodaInsight | null>((finish) => {
				let dir: string | null = null;
				const cleanup = (): void => {
					// A process that is still being killed can hold the folder on Windows: then it is left for the system to clear.
					try {
						if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
					} catch {
						// Nothing in it but an empty list of MCP servers.
					}
					dir = null;
				};
				const end = (value: PodaInsight | null): void => {
					cleanup();
					finish(value);
				};
				try {
					// A folder of its own for each call, outside any project: nothing of the project is loaded with it, and nobody else writes there.
					dir = mkdtempSync(join(tmpdir(), "poda-insight-"));
					const mcpConfigPath = join(dir, "sin-mcp.json");
					writeFileSync(mcpConfigPath, '{"mcpServers":{}}\n', { encoding: "utf8", flag: "wx", mode: 0o600 });
					const command = loadIduConfig().clis.claude?.command ?? "claude";
					const cli = unwrapCmdExecutable(command, claudeInsightArgs(insightPrompt(history), mcpConfigPath));
					const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("IDU_") || name === "IDU_HOME"));
					child = spawn(cli.command, cli.args, { cwd: dir, env: { ...env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, shell: cli.isShell });
					const lines = new PodaLineBuffer(400_000);
					let out = "";
					const deadline = setTimeout(() => {
						void killChildTreeAsync(child);
						end(null);
					}, DEADLINE_MS);
					deadline.unref();
					child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
						if (lines.push(chunk).overflow) void killChildTreeAsync(child);
						else out += chunk;
					});
					child.once("error", () => end(null));
					child.once("close", () => {
						clearTimeout(deadline);
						try {
							const result = JSON.parse(out) as { result?: unknown; is_error?: unknown; total_cost_usd?: unknown };
							const costUsd = typeof result.total_cost_usd === "number" ? result.total_cost_usd : null;
							const parsed = !cancelled && typeof result.result === "string" && result.is_error !== true ? parseInsight(result.result) : null;
							// What it cost is counted even when its answer is not used.
							end({ recap: parsed?.recap ?? "", suggestion: parsed?.suggestion ?? "", costUsd, account: insightAccount(result) });
						} catch {
							end(null);
						}
					});
				} catch {
					end(null);
				}
			});
			return {
				cancel: () => {
					cancelled = true;
					void killChildTreeAsync(child);
				},
				done,
			};
		},
	};
}
