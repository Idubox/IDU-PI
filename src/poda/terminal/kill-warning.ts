/**
 * Warning only: notices commands that end processes by name or by a pid that
 * the same log does not show as started by the run.
 */
import { commandsOfLog } from "./activity.js";

const MAX_COMMAND_CHARS = 160;

function splitSegments(command: string): string[][] {
	const segments: string[][] = [];
	let tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	const pushToken = (): void => {
		if (current) {
			tokens.push(current);
			current = "";
		}
	};
	const pushSegment = (): void => {
		pushToken();
		if (tokens.length > 0) segments.push(tokens);
		tokens = [];
	};
	for (let index = 0; index < command.length; index++) {
		const ch = command[index]!;
		if (quote) {
			if (ch === quote) quote = null;
			else current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "\r") {
			pushSegment();
			continue;
		}
		if ((ch === "&" && command[index + 1] === "&") || (ch === "|" && command[index + 1] === "|")) {
			pushSegment();
			index += 1;
			continue;
		}
		if (ch === "|" || ch === "&") {
			pushSegment();
			continue;
		}
		if (/\s/.test(ch)) {
			pushToken();
			continue;
		}
		current += ch;
	}
	pushSegment();
	return segments;
}

function commandName(token: string): string {
	return token.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat)$/, "");
}

function flagName(token: string): string {
	return token.toLowerCase().replace(/^\/+/, "/").replace(/^--?/, "-");
}

interface KillAction {
	byName: boolean;
	pids: number[];
}

function numericPid(token: string): number | null {
	return /^\d+$/.test(token) ? Number(token) : null;
}

function actionOfSegment(segment: string[]): KillAction | null {
	const action: KillAction = { byName: false, pids: [] };
	let found = false;
	for (let index = 0; index < segment.length; index++) {
		const name = commandName(segment[index]!);
		const rest = segment.slice(index + 1);
		if (name === "taskkill") {
			found = true;
			for (let i = 0; i < rest.length; i++) {
				const flag = flagName(rest[i]!);
				if (flag === "/im" || flag === "-im") action.byName = true;
				else if (flag === "/pid" || flag === "-pid") {
					const pid = numericPid(rest[i + 1] ?? "");
					if (pid !== null) action.pids.push(pid);
					i += 1;
				} else if (flag === "/fi" || flag === "-fi") {
					const filter = (rest.slice(i + 1).join(" ") || "").toLowerCase();
					if (/imagename|windowtitle|services|username/.test(filter)) action.byName = true;
					for (const match of filter.matchAll(/\bpid\s+eq\s+(\d+)/g)) action.pids.push(Number(match[1]));
					i += 1;
				}
			}
		} else if (name === "stop-process" || name === "spps") {
			found = true;
			let explicit = false;
			for (let i = 0; i < rest.length; i++) {
				const flag = flagName(rest[i]!);
				if (flag === "-name" || flag === "-processname") {
					action.byName = true;
					explicit = true;
					i += 1;
				} else if (flag === "-id") {
					const pid = numericPid(rest[i + 1] ?? "");
					if (pid !== null) action.pids.push(pid);
					explicit = true;
					i += 1;
				} else {
					const pid = numericPid(rest[i]!);
					if (pid !== null) {
						action.pids.push(pid);
						explicit = true;
					}
				}
			}
			if (!explicit) action.byName = true;
		} else if (name === "pkill" || name === "killall" || name === "tskill" || name === "pskill") {
			found = true;
			action.byName = true;
		} else if (name === "wmic") {
			const text = rest.join(" ");
			if (/\bprocess\b/i.test(text) && (/\bdelete\b/i.test(text) || /\bterminate\b/i.test(text))) {
				found = true;
				const pids = [...text.matchAll(/\bprocessid\s*=\s*(\d+)/gi)].map((match) => Number(match[1]));
				if (pids.length > 0) action.pids.push(...pids);
				else action.byName = true;
			}
		} else if (name === "kill" || name === "kill.exe") {
			found = true;
			for (let i = 0; i < rest.length; i++) {
				const token = rest[i]!;
				const flag = flagName(token);
				if (flag === "-name" || flag === "-processname") {
					action.byName = true;
					i += 1;
					continue;
				}
				if (flag === "-id") {
					const pid = numericPid(rest[i + 1] ?? "");
					if (pid !== null) action.pids.push(pid);
					i += 1;
					continue;
				}
				if (token.startsWith("-") || token.startsWith("%") || token.startsWith("$")) continue;
				const pid = numericPid(token);
				if (pid !== null) action.pids.push(pid);
			}
		}
	}
	return found ? action : null;
}

function killActionsOf(command: string): KillAction[] {
	const actions: KillAction[] = [];
	for (const match of command.matchAll(/\bprocess\.kill\(\s*(\d+)/g)) actions.push({ byName: false, pids: [Number(match[1])] });
	const visit = (text: string): void => {
		for (const segment of splitSegments(text)) {
			const action = actionOfSegment(segment);
			if (action) actions.push(action);
			// `bash -lc "taskkill /PID 1"` keeps the inner command as one quoted token.
			for (const token of segment) if (/\s/.test(token) && /\b(?:taskkill|stop-process|pkill|killall|tskill|wmic|kill)\b/i.test(token)) visit(token);
		}
	};
	visit(command);
	return actions;
}

/** Only what says that it was started. A pid that a listing of processes shows proves nothing: that is how a stranger was once ended. */
const STARTED_PID_PATTERNS: readonly RegExp[] = [/\[\d+\]\s+(\d+)\b/g, /\b(?:started|spawned|launched|arrancad[oa]|iniciad[oa])\b[^\d\n]{0,40}?\b(\d{2,})\b/gi];

/** An event with what the model says or thinks. That it believes a process to be its own proves nothing: only what a tool printed does. */
const MODEL_WORDS_RE = /"type":\s*"(?:text|thinking|reasoning|agent_message|assistant|message_\w+|turn_end|agent_end)"/;

/** Pids that the log shows as started by the run itself, leaving out the kill commands. */
function startedPidsOf(log: string, commands: readonly string[]): Set<number> {
	const pids = new Set<number>();
	const killTexts = commands.map((command) => command.replace(/\s+/g, " ").trim());
	for (const line of log.split(/\r?\n/)) {
		if (MODEL_WORDS_RE.test(line)) continue;
		const flat = line.replace(/\\"/g, '"');
		if (killTexts.some((command) => command && flat.includes(command))) continue;
		for (const pattern of STARTED_PID_PATTERNS) {
			pattern.lastIndex = 0;
			for (const match of line.matchAll(pattern)) pids.add(Number(match[1]));
		}
	}
	return pids;
}

function shorten(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim();
	return flat.length > MAX_COMMAND_CHARS ? `${flat.slice(0, MAX_COMMAND_CHARS - 1)}…` : flat;
}

/** One warning line per command that ends processes by name or by a pid the log does not show as started by it. Never throws. */
export function processKillWarnings(logText: string): string[] {
	const warnings: string[] = [];
	try {
		const commands = commandsOfLog(logText);
		const startedPids = startedPidsOf(logText, commands);
		for (const command of commands) {
			const actions = killActionsOf(command);
			const offending = actions.some(
				(action) => action.byName || action.pids.some((pid) => !startedPids.has(pid)),
			);
			if (!offending) continue;
			const line = `Aviso: cerró procesos que no consta que arrancara: ${shorten(command)}`;
			if (!warnings.includes(line)) warnings.push(line);
		}
	} catch {
		// Warning only: a malformed log never changes the result.
	}
	return warnings;
}
