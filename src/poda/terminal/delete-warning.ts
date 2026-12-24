/**
 * Warning only: notices recursive delete commands whose target is an absolute
 * or home path outside the project and outside the run's own temp folder.
 */
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { commandsOfLog } from "./activity.js";
import { gitBashTmpMatches, runTmpDirFor } from "../../run-tmp.js";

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
	return token.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "");
}

function isAbsoluteOrHome(token: string): boolean {
	const value = token.trim();
	return value.startsWith("~") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.startsWith("//") || value.startsWith("/");
}

function expandHome(token: string): string {
	if (token === "~") return homedir();
	if (token.startsWith("~/") || token.startsWith("~\\")) return resolve(homedir(), token.slice(2));
	return token;
}

function isInside(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function targetsOfDelete(segment: string[]): string[] {
	for (let index = 0; index < segment.length; index++) {
		const token = segment[index]!;
		const name = commandName(token);
		const rest = segment.slice(index + 1);
		let recursive = false;
		let options: (token: string) => boolean = () => false;
		if (name === "rm") {
			options = (value) => value.startsWith("-") && (value === "--recursive" || /^-[^-]*[rR]/.test(value) || /^--recurse$/i.test(value));
			recursive = rest.some(options);
			if (recursive) return rest.filter((value) => !value.startsWith("-") && !value.startsWith("--"));
		} else if (name === "remove-item") {
			options = (value) => /^-(?:recurse|r)$/i.test(value);
			recursive = rest.some(options);
			if (recursive) return rest.filter((value) => !value.startsWith("-"));
		} else if (name === "rmdir" || name === "rd") {
			options = (value) => /^\/[sq]$/i.test(value);
			recursive = rest.some((value) => /^\/s$/i.test(value));
			if (recursive) return rest.filter((value) => !options(value));
		}
	}
	return [];
}

/** Targets of recursive deletes that leave the project and the run's own temp folder. */
export function offendingDeleteTargets(command: string, workingDir: string, runId?: string, home?: string, tmpMatches = gitBashTmpMatches): string[] {
	const runTmpDir = runId ? runTmpDirFor(runId, home) : null;
	const offenders: string[] = [];
	const visit = (text: string): void => {
		for (const segment of splitSegments(text)) {
			for (const target of targetsOfDelete(segment)) {
				if (!isAbsoluteOrHome(target)) continue;
				const cleaned = target.replace(/^["']|["']$/g, "");
				// Only in Git Bash is /tmp another folder; elsewhere it is a path as any other.
				if (process.platform === "win32" && (cleaned === "/tmp" || cleaned.startsWith("/tmp/"))) {
					if (runTmpDir && tmpMatches(runTmpDir)) continue;
					offenders.push(target);
					continue;
				}
				const expanded = expandHome(cleaned);
				if (isInside(workingDir, expanded)) continue;
				if (runTmpDir && isInside(runTmpDir, expanded)) continue;
				offenders.push(target);
			}
			// `bash -lc "rm -rf /x"` keeps the inner command as one quoted token.
			for (const token of segment) if (/\s/.test(token) && /\b(?:rm|remove-item|rmdir|rd)\b/i.test(token)) visit(token);
		}
	};
	visit(command);
	return offenders;
}

/** Cut in the middle: the order is at the start, and what it deletes, at the end. */
function shorten(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim();
	if (flat.length <= MAX_COMMAND_CHARS) return flat;
	const start = 60;
	return `${flat.slice(0, start)}…${flat.slice(-(MAX_COMMAND_CHARS - start - 1))}`;
}

/** One warning line per offending registered command. Never throws. */
export function recursiveDeleteWarnings(log: string, workingDir: string, runId?: string, home?: string, tmpMatches = gitBashTmpMatches): string[] {
	const warnings: string[] = [];
	try {
		for (const command of commandsOfLog(log)) {
			if (offendingDeleteTargets(command, workingDir, runId, home, tmpMatches).length === 0) continue;
			const line = `Aviso: borrado recursivo fuera del proyecto y de su carpeta temporal: ${shorten(command)}`;
			if (!warnings.includes(line)) warnings.push(line);
		}
	} catch {
		// Warning only: a malformed log never changes the result.
	}
	return warnings;
}
