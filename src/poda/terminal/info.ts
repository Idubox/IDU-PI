/**
 * PODA terminal — what idu-pi and the project know, for quick reading from the conversation.
 *
 * Reads, and the one stop that the user asks for. Nothing here starts an agent.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { IDU_LOGS_DIR, IDU_SESSIONS_DIR } from "../../config.js";
import { CrossCliProcessManager, isSafeLogPath } from "../../process-manager.js";
import { hasAntigravityCredentials, hasClaudeCredentials, hasCodexCredentials, readClaudeOAuthQuota, readHarnessQuota, readQuotaSnapshots } from "../../quota.js";
import {
	formatProviderQuotaReport,
	readProviderQuotaReadings,
	summarizeDelegationTokens,
	type ProviderQuotaReading,
} from "../../provider-quota.js";
import { readPodaDelegations, type PodaDelegationRecord } from "./delegations.js";
import { PodaKeyStore, PODA_KEY_PROVIDERS } from "./keys.js";
import { redactSecretsInText } from "../../security-scan.js";
import { trimSessionMessages } from "./project-memory.js";
import { extractCleanSummary } from "../../summary.js";
import { runActivity, runProgress } from "./activity.js";
import { extractUsage } from "../../usage.js";
import { accountInput, accountOutput, tokenAccount } from "./token-accounting.js";
import { cachedQuotaReading, limitAccountOf, quotaReadingOf, type PodaQuotaReading } from "./limits.js";

const LIVE_TOKENS_EVERY_MS = 8_000;
/** How long the stop of a run from the screen is waited for. */
const STOP_RUNS_MS = 8_000;
const MAX_LIVE_LOG_BYTES = 16 * 1024 * 1024;
import type { QuotaSnapshot, UsageReport } from "../../types.js";
import { PODA_POWERSHELL_PATH } from "./keys.js";
import { endRun } from "./run-stop.js";
import { markUserStop, settleUserStop } from "./user-stops.js";

export interface PodaRunInfo {
	readonly runId: string;
	readonly slot: string;
	readonly harness: string;
	readonly model: string;
	readonly status: "pending" | "running" | "completed" | "failed" | "timeout";
	readonly startedAt: string;
	/** The turn of the orchestrator that started it, or null when the user did, with @. */
	readonly turnId: string | null;
	readonly bytes: number;
	/** What the CLI reported it cost, when it did. */
	readonly costUsd: number | null;
	/** What it read and wrote, as its CLI reported it: `cached` is the part of `input` read again from the provider's cache. A category its CLI did not report stays null. */
	readonly tokens?: { readonly input: number | null; readonly output: number | null; readonly cached: number | null } | null;
	readonly pids: readonly number[];
	/** When it last wrote something, in milliseconds. Only of a run at work, and when that is known. */
	readonly lastActivityAt?: number | null;
}

/**
 * What one run read and wrote, counted the same way for every CLI: `input` holds what was read from the cache too, and
 * `output` the reasoning that a CLI reports apart. Claude, OpenCode and Pi give the cache apart from their input; Codex and
 * Command Code count it inside. A cache larger than the input can only be apart.
 */
export function podaRunTokens(harness: string, usage: UsageReport | undefined): PodaRunInfo["tokens"] {
	const account = tokenAccount(harness, usage);
	if (!account) return null;
	const input = accountInput(account);
	const output = accountOutput(account);
	const cached = account.cacheRead;
	if (input === null && output === null && cached === null) return null;
	return { input, output, cached };
}

export interface PodaChange {
	readonly status: string;
	readonly path: string;
	readonly added: number | null;
	readonly removed: number | null;
}

export type PodaListKind = "ramas" | "issues" | "pr";

/** A conversation that the CLI itself keeps, to take it up again. */
export interface PodaCliSession {
	readonly id: string;
	readonly modifiedAt: string;
	readonly title: string;
	readonly bytes: number;
	/** Where it was opened: by PODA or another program (`sdk`), or in the CLI itself (`cli`) with all its context. */
	readonly origin: "sdk" | "cli";
}

export interface PodaSessionMessage {
	readonly role: "user" | "assistant";
	readonly text: string;
}

export interface PodaProviderQuotaSummary {
	readonly label: string;
	readonly detail: string;
	readonly tone: "good" | "warn" | "bad";
}

export interface PodaInfoPort {
	status(workingDir: string): Promise<readonly string[]>;
	sessions(): readonly string[];
	/** Reads the cache of 10 minutes: Claude and Antigravity spend one small call when it is empty. */
	quota(): Promise<readonly string[]>;
	/** Active providers that report live quota/balance (cached 5 min, free HTTP GET only). */
	providerQuotas?(): Promise<readonly PodaProviderQuotaSummary[]>;
	/** Last quota reading PODA already made for an account (memory or its cache); never a new network read. */
	quotaReading?(account: string): PodaQuotaReading | null;
	/** The runs that this terminal, or its orchestrator, started: the owner is written in the run, not guessed from the time. Newest first. */
	runs(terminalId: string): readonly PodaRunInfo[];
	/** What a run has written so far, cleaned. */
	/** `activity`: the agent's tool calls and thoughts, oldest first. `progress`: its last public advance. */
	runOutput(runId: string): { readonly status: string; readonly text: string; readonly activity?: readonly string[]; readonly progress?: string | null };
	/** Stops the runs and returns the ones that could not be confirmed stopped. `byUser`: the user chose them, and the orchestrator is told so. */
	stopRuns(runIds: readonly string[], options?: { readonly byUser?: boolean }): Promise<readonly string[]>;
	/** Rejects when git cannot say: an empty list means that nothing changed. */
	changes(workingDir: string): Promise<readonly PodaChange[]>;
	diff(workingDir: string, path: string): Promise<string>;
	list(kind: PodaListKind, workingDir: string): Promise<string>;
	copy(text: string): Promise<boolean>;
	/** The sessions that a CLI keeps for a folder. Only Claude Code is read so far. Newest first. */
	cliSessions(cli: string, workingDir: string): readonly PodaCliSession[];
	/** The last messages of one of them, to show when it is taken up. */
	sessionTail(cli: string, id: string, workingDir: string): readonly PodaSessionMessage[];
}

/** Claude Code names the folder of a project by replacing everything that is not a letter or a digit with a dash. */
export function claudeProjectDir(workingDir: string, home = homedir()): string {
	return join(home, ".claude", "projects", workingDir.replace(/[^A-Za-z0-9]/g, "-"));
}

/** Reads at most `bytes` from the start or the end of a regular file. A link or a device reads nothing. */
export function readBounded(path: string, from: "start" | "end", bytes: number): { readonly text: string; readonly whole: boolean } {
	let fd: number | null = null;
	try {
		if (!lstatSync(path).isFile()) return { text: "", whole: true };
		fd = openSync(path, "r");
		const size = fstatSync(fd).size;
		const length = Math.min(size, bytes);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, from === "start" ? 0 : size - length);
		const whole = size <= bytes;
		// A cut can fall inside a character: what is left of it is dropped, not shown as a broken one.
		const decoded = buffer.toString("utf8");
		return { text: whole ? decoded : from === "start" ? decoded.replace(/\uFFFD+$/, "") : decoded.replace(/^\uFFFD+/, ""), whole };
	} catch {
		return { text: "", whole: true };
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

function sameFolder(a: string, b: string): boolean {
	const normal = (value: string): string => value.replace(/[\\/]+$/, "").replaceAll("\\", "/").toLowerCase();
	return normal(a) === normal(b);
}

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The words of a message of a transcript, without what the harness added around them. */
function claudeMessageText(record: Record<string, unknown>): string | null {
	if (record.isMeta === true || record.isSidechain === true) return null;
	const message = record.message as { content?: unknown } | undefined;
	const content = message?.content;
	const parts = typeof content === "string" ? [content] : Array.isArray(content) ? content.flatMap((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string" ? [(block as { text: string }).text] : [])) : [];
	const text = parts.join("\n").trim();
	return text && !text.startsWith("<") ? text : null;
}

function readClaudeLines(path: string, from: "start" | "end", bytes: number): Record<string, unknown>[] {
	const { text: raw, whole } = readBounded(path, from, bytes);
	const cutAtEnd = !whole;
	const lines = raw.split("\n");
	// A cut leaves half a line at that end. A file read whole has none.
	const complete = !cutAtEnd ? lines : from === "start" ? lines.slice(0, -1) : lines.slice(1);
	return complete.flatMap((line) => {
		try {
			const parsed = JSON.parse(line) as unknown;
			return parsed && typeof parsed === "object" ? [parsed as Record<string, unknown>] : [];
		} catch {
			return [];
		}
	});
}

export function podaGitBranch(dir: string): string | null {
	try {
		return execFileSync("git", [...gitLooking(dir, "rev-parse", "--abbrev-ref", "HEAD")], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
	} catch {
		return null;
	}
}

/**
 * Git for looking, in the folder of someone else's project: no program that its configuration names runs (file system monitor, external
 * diff, text conversion), nothing is written to its index, and a path is a path, not a pattern.
 */
function gitLooking(dir: string, ...args: string[]): readonly string[] {
	return ["-c", "core.fsmonitor=false", "-c", "core.pager=cat", "--no-optional-locks", "--literal-pathspecs", "-C", dir, ...args];
}

function runCapture(command: string, args: readonly string[], cwd: string, deadlineMs: number): Promise<{ readonly code: number | null; readonly out: string; readonly err: string }> {
	return new Promise((finish) => {
		execFile(command, [...args], { cwd, encoding: "utf8", windowsHide: true, timeout: deadlineMs, maxBuffer: 8 * 1024 * 1024 }, (error, out, err) => {
			const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0;
			finish({ code, out: String(out ?? ""), err: String(err ?? "") });
		});
	});
}

const ago = (iso: string): string => {
	const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
	return minutes < 60 ? `${minutes} min` : minutes < 2880 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} d`;
};

/** `IDU-20261218190814-audit-1-uugo` → when the run began, in milliseconds. */
function runStart(name: string): number | null {
	const match = /^IDU-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-/.exec(name);
	return match ? Date.UTC(+match[1]!, +match[2]! - 1, +match[3]!, +match[4]!, +match[5]!, +match[6]!) : null;
}

const MAX_DIFF_LINES = 600;

/** When a run last wrote: what its record says, or its log if that is later. */
function lastActivityOf(record: { readonly logPath: string; readonly startedAt: string; readonly lastActivityAt?: string | null }): number | null {
	let at = Math.max(...[record.startedAt, record.lastActivityAt ?? ""].map((moment) => Date.parse(moment) || 0));
	try {
		if (isSafeLogPath(record.logPath)) at = Math.max(at, lstatSync(record.logPath).mtimeMs);
	} catch {
		// Only what the record says.
	}
	return at || null;
}

const QUOTA_GOOD_TTL_MS = 60 * 60 * 1000;
const CLAUDE_OAUTH_TRY_EVERY_MS = 5 * 60 * 1000;

interface GoodQuotaRow {
	readonly label: string;
	readonly detail: string;
	readonly tone: PodaProviderQuotaSummary["tone"];
	readonly atMs: number;
}

function quotaAgeText(ageMs: number): string {
	const minutes = Math.max(0, Math.round(ageMs / 60_000));
	if (minutes === 0) return "<1 min";
	if (minutes < 60) return `${minutes} min`;
	if (minutes < 2880) return `${Math.round(minutes / 60)} h`;
	return `${Math.round(minutes / 1440)} d`;
}

function quotaTime(iso: string | undefined, fallback: number): number {
	const parsed = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : fallback;
}

function quotaSpecialFailure(label: string, reason: string): PodaProviderQuotaSummary | null {
	if (/HTTP 401|HTTP 403/i.test(reason)) return { label, detail: "401 (renovar clave)", tone: "bad" };
	if (/sin plan activo/i.test(reason)) return { label, detail: "sin plan activo", tone: "warn" };
	return null;
}

function quotaPassingFailure(reason: string): boolean {
	if (/URL base|sin lector de cuota|sin clave utilizable|endpoint de cuota no encontrado/i.test(reason)) return false;
	return (
		/HTTP\s+(?:429|5\d\d)\b/i.test(reason) ||
		/\b(?:429|5\d\d)\b/.test(reason) ||
		/no respondi|no respondió|sin respuesta|no answer|fall[oó] la consulta de red|consulta de red|network|timeout|tiempo agotado|rate limit|no trajo|sin datos|vac[ií]a|no contiene lineas de cuota|ilegible o ausente/i.test(reason)
	);
}

function summarizeCliQuota(snap: QuotaSnapshot): { readonly detail: string; readonly tone: PodaProviderQuotaSummary["tone"] } | null {
	const meters = Object.values(snap.meters);
	let minPct: number | null = null;
	const parts: string[] = [];
	for (const meter of meters) {
		const wParts: string[] = [];
		for (const [name, w] of Object.entries(meter.windows)) {
			if (w.remainingPercent === null || w.remainingPercent === undefined) continue;
			if (minPct === null || w.remainingPercent < minPct) minPct = w.remainingPercent;
			wParts.push(`${name === "week" ? "sem" : name} ${Math.round(w.remainingPercent)}%`);
		}
		if (wParts.length > 0) parts.push(meters.length > 1 ? `${meter.id.startsWith("gemini") ? "Gem" : "Cl"} ${wParts[0]}` : wParts.join(" · "));
	}
	if (parts.length === 0) return null;
	return { detail: parts.join(" · "), tone: minPct === null ? "good" : minPct <= 10 ? "bad" : minPct <= 25 ? "warn" : "good" };
}

function summarizeProviderQuota(reading: ProviderQuotaReading): { readonly detail: string; readonly tone: PodaProviderQuotaSummary["tone"] } {
	let minPct: number | null = null;
	const parts: string[] = [];
	for (const w of reading.windows) {
		if (w.remainingPercent !== null) {
			if (minPct === null || w.remainingPercent < minPct) minPct = w.remainingPercent;
			const short = w.id === "week" ? "sem" : w.id === "month" ? "mes" : w.id === "free-day" ? "gratis" : w.id;
			parts.push(`${short} ${Math.round(w.remainingPercent)}%`);
		}
	}
	if (reading.balance?.remaining !== null && reading.balance?.remaining !== undefined) {
		parts.push(reading.balance.unit === "usd" ? `$${reading.balance.remaining.toFixed(2)}` : `${Math.round(reading.balance.remaining * 10) / 10} cr`);
	} else if (reading.spend?.monthly !== null && reading.spend?.monthly !== undefined) {
		parts.push(`$${reading.spend.monthly.toFixed(2)}/m`);
	}
	return {
		detail: parts.join(" · ") || (reading.provider === "opendesign" ? "activo (sin API cuota)" : "activo"),
		tone: minPct === null ? "good" : minPct <= 10 ? "bad" : minPct <= 25 ? "warn" : "good",
	};
}

export function idupiInfoPort(options: {
	readonly home?: string;
	readonly readCliQuotas?: typeof readQuotaSnapshots;
	readonly readProviderQuotas?: () => Promise<ProviderQuotaReading[]>;
	readonly readDelegations?: () => readonly PodaDelegationRecord[];
	readonly readHarnessQuota?: typeof readHarnessQuota;
	readonly readClaudeOAuthQuota?: typeof readClaudeOAuthQuota;
	readonly now?: () => number;
} = {}): PodaInfoPort {
	const home = options.home ?? homedir();
	const manager = (): CrossCliProcessManager => CrossCliProcessManager.getInstance();
	const lastGoodQuotas = new Map<string, GoodQuotaRow>();
	const lastQuotaReadings = new Map<string, QuotaSnapshot>();
	const rememberQuota = (snapshot: QuotaSnapshot | null | undefined): void => {
		if (!snapshot || snapshot.unknownReason) return;
		const account = limitAccountOf(snapshot.harness) ?? snapshot.harness;
		const previous = lastQuotaReadings.get(account);
		if (!previous || (Date.parse(snapshot.capturedAt) || 0) >= (Date.parse(previous.capturedAt) || 0)) lastQuotaReadings.set(account, snapshot);
	};
	let lastClaudeOAuthAt: number | null = null;
	let lastClaudeAttemptOk = false;
	const rememberGoodQuota = (key: string, summary: { readonly label: string; readonly detail: string; readonly tone: PodaProviderQuotaSummary["tone"] }, atMs: number): void => {
		const previous = lastGoodQuotas.get(key);
		if (!previous || atMs >= previous.atMs) lastGoodQuotas.set(key, { ...summary, atMs });
	};
	const fallbackQuota = (key: string, label: string, now: number): PodaProviderQuotaSummary => {
		const good = lastGoodQuotas.get(key);
		if (good && now - good.atMs < QUOTA_GOOD_TTL_MS) {
			return { label, detail: `${good.detail} · hace ${quotaAgeText(now - good.atMs)}`, tone: good.tone };
		}
		return { label, detail: "sin lectura ahora", tone: "warn" };
	};
	const cliAccountExists = (harness: "codex" | "antigravity" | "claude"): boolean =>
		harness === "claude" ? hasClaudeCredentials(home) : harness === "codex" ? hasCodexCredentials(home) : hasAntigravityCredentials(home);
	/** What an agent at work has spent so far, read from its log: idu-pi writes the figures only when the run ends. */
	const live = new Map<string, { readonly bytes: number; readonly atMs: number; readonly tokens: PodaRunInfo["tokens"] }>();
	const liveTokens = (record: { readonly runId: string; readonly logPath: string; readonly bytesEmitted?: number; readonly profile: { readonly harness: string } }): PodaRunInfo["tokens"] => {
		const bytes = record.bytesEmitted ?? 0;
		const known = live.get(record.runId);
		// Read again when the log grew, at most every few seconds: a long log costs a moment to read.
		if (known && (known.bytes === bytes || Date.now() - known.atMs < LIVE_TOKENS_EVERY_MS)) return known.tokens;
		let tokens: PodaRunInfo["tokens"] = known?.tokens ?? null;
		try {
			if (isSafeLogPath(record.logPath) && /\.log$/.test(record.logPath) && resolve(record.logPath).startsWith(`${resolve(IDU_LOGS_DIR)}${sep}`)) {
				// A log too long to read often is not read at all: its figures come when the run ends.
				if (statSync(record.logPath).size <= MAX_LIVE_LOG_BYTES) {
					const read = readBounded(record.logPath, "start", MAX_LIVE_LOG_BYTES);
					// A log cut at the start would count only part: what cannot be counted whole is not counted.
					if (read.whole) tokens = podaRunTokens(record.profile.harness, extractUsage(read.text, record.profile.harness));
				}
			}
		} catch {
			// Without figures the screen shows the time it has been working.
		}
		live.set(record.runId, { bytes, atMs: Date.now(), tokens });
		return tokens;
	};
	/** Who started each run: that never changes. */
	const runOwners = new Map<string, string>();
	/** The runs that ended, with the moment and size of the record they were read from. */
	const endedRuns = new Map<string, { readonly stamp: string; readonly run: PodaRunInfo }>();
	const stampOf = (path: string): string | null => {
		try {
			const stat = statSync(path);
			return `${stat.mtimeMs} ${stat.size}`;
		} catch {
			return null;
		}
	};
	return {
		status: async (workingDir) => {
			const result = await manager().getCapabilities({ projectPath: workingDir });
			const ok = result.installedClis.filter((cli) => cli.available).length;
			return [
				`Flota activa: ${result.activeFleet} (${result.fleetSource}) · otras: ${(result.availableFleets ?? []).filter((name) => name !== result.activeFleet).join(", ") || "ninguna"}`,
				`CLIs (${ok}/${result.installedClis.length}): ${result.installedClis.map((cli) => `${cli.available ? "●" : "○"} ${cli.name}`).join("  ")}`,
				`Perfiles: ${Object.keys(result.profiles).length}. Regla de un solo orquestador: activa.`,
			];
		},
		sessions: () =>
			manager()
				.listSessions()
				.slice(0, 12)
				.map((entry) => `${entry.profile.padEnd(10)} ${entry.harness.padEnd(12)} ${String(entry.turnCount).padStart(3)} turnos · hace ${ago(entry.lastActiveAt)} · ${entry.workingDir.replace(homedir(), "~")}`),
		quota: async () => {
			const readCli = options.readCliQuotas ?? ((opts) => readQuotaSnapshots(opts));
			const readProviders = options.readProviderQuotas ?? (() => {
				const keyStore = options.home ? new PodaKeyStore({ filePath: join(options.home, ".idu", "poda", "keys.json") }) : new PodaKeyStore();
				return readProviderQuotaReadings({
					homeDir: home,
					fresh: false,
					podaKeyProviders: PODA_KEY_PROVIDERS.map((entry) => entry.id),
					readPodaKey: (provider) => {
						const match = PODA_KEY_PROVIDERS.find((entry) => entry.id === provider);
						return match ? keyStore.reveal(match.id) : null;
					},
				});
			});
			const readDelegations = options.readDelegations ?? (() => readPodaDelegations());
			const [snapshots, providerReadings] = await Promise.all([
				readCli({ fresh: false }),
				readProviders().catch(() => [] as ProviderQuotaReading[]),
			]);
			for (const snapshot of snapshots) rememberQuota(snapshot);
			const cliLines = snapshots.map((snapshot) => {
				const windows = Object.values(snapshot.meters).flatMap((meter) => Object.entries(meter.windows).map(([name, window]) => `${name} ${window.remainingPercent === null || window.remainingPercent === undefined ? "?" : `${Math.round(window.remainingPercent)} %`}`));
				return `  ${snapshot.harness.padEnd(14)} ${windows.join(" · ") || snapshot.unknownReason || "sin lectura"}${snapshot.stale ? "  (de caché)" : ""}`;
			});
			const summary = summarizeDelegationTokens(readDelegations(), Date.now());
			return ["CUOTAS POR CLI", ...cliLines, ...formatProviderQuotaReport(providerReadings, summary, Date.now())];
		},
		quotaReading: (account) => {
			const wanted = limitAccountOf(account);
			if (!wanted) return null;
			let best: PodaQuotaReading | null = null;
			const consider = (reading: PodaQuotaReading | null): void => {
				if (reading && (!best || (Date.parse(reading.at) || 0) > (Date.parse(best.at) || 0))) best = reading;
			};
			consider(quotaReadingOf(lastQuotaReadings.get(wanted) ?? null));
			consider(cachedQuotaReading(wanted));
			return best;
		},
		providerQuotas: async () => {
			const now = options.now?.() ?? Date.now();
			const readProviders = options.readProviderQuotas ?? (() => {
				const keyStore = options.home ? new PodaKeyStore({ filePath: join(options.home, ".idu", "poda", "keys.json") }) : new PodaKeyStore();
				return readProviderQuotaReadings({
					homeDir: home,
					fresh: false,
					podaKeyProviders: PODA_KEY_PROVIDERS.map((entry) => entry.id),
					readPodaKey: (provider) => {
						const match = PODA_KEY_PROVIDERS.find((entry) => entry.id === provider);
						return match ? keyStore.reveal(match.id) : null;
					},
				});
			});
			const readHarness = options.readHarnessQuota ?? ((harness: string) => readHarnessQuota(harness));
			const readClaudeOAuth = options.readClaudeOAuthQuota ?? ((at: number) => readClaudeOAuthQuota(at));
			const summaries: PodaProviderQuotaSummary[] = [];
			// 1. CLI account quotas — NEVER calls a model from the sidebar (uses cached/free HTTP only).
			const cliLabels: Readonly<Record<"codex" | "antigravity" | "claude", string>> = {
				codex: "OpenAI (codex)",
				claude: "Claude",
				antigravity: "Antigravity",
			};
			for (const harness of ["codex", "antigravity", "claude"] as const) {
				if (!cliAccountExists(harness)) continue;
				const label = cliLabels[harness];
				const key = `cli:${harness}`;
				if (harness === "claude") {
					const cached = await readHarness("claude").catch(() => null);
					rememberQuota(cached);
					const cachedSummary = cached && !cached.unknownReason ? summarizeCliQuota(cached) : null;
					const cachedAt = cached ? quotaTime(cached.capturedAt, now) : now;
					if (cachedSummary) rememberGoodQuota(key, { label, ...cachedSummary }, cachedAt);
					const cachedFresh = cachedSummary !== null && now - cachedAt < CLAUDE_OAUTH_TRY_EVERY_MS;
					if (cachedFresh) {
						summaries.push({ label, detail: cachedSummary!.detail, tone: cachedSummary!.tone });
						continue;
					}
					const due = lastClaudeOAuthAt === null || now - lastClaudeOAuthAt >= CLAUDE_OAUTH_TRY_EVERY_MS;
					if (!due) {
						const good = lastGoodQuotas.get(key);
						if (lastClaudeAttemptOk && good) {
							summaries.push({ label, detail: good.detail, tone: good.tone });
						} else {
							const special = cached?.unknownReason ? quotaSpecialFailure(label, cached.unknownReason) : null;
							summaries.push(special ?? fallbackQuota(key, label, now));
						}
						continue;
					}
					lastClaudeOAuthAt = now;
					const oauth = await readClaudeOAuth(now).catch(() => null);
					rememberQuota(oauth);
					const oauthSummary = oauth && !oauth.unknownReason ? summarizeCliQuota(oauth) : null;
					if (oauthSummary) {
						lastClaudeAttemptOk = true;
						const atMs = quotaTime(oauth!.capturedAt, now);
						rememberGoodQuota(key, { label, ...oauthSummary }, atMs);
						summaries.push({ label, detail: oauthSummary.detail, tone: oauthSummary.tone });
					} else {
						lastClaudeAttemptOk = false;
						const special = cached?.unknownReason ? quotaSpecialFailure(label, cached.unknownReason) : null;
						summaries.push(special ?? fallbackQuota(key, label, now));
					}
					continue;
				}
				const snap = await readHarness(harness).catch(() => null);
				rememberQuota(snap);
				const special = snap?.unknownReason ? quotaSpecialFailure(label, snap.unknownReason) : null;
				if (special) {
					summaries.push(special);
					continue;
				}
				if (snap && !snap.unknownReason) {
					const summary = summarizeCliQuota(snap);
					const atMs = quotaTime(snap.capturedAt, now);
					if (summary) {
						rememberGoodQuota(key, { label, ...summary }, atMs);
						if (now - atMs < QUOTA_GOOD_TTL_MS) {
							summaries.push({ label, detail: summary.detail, tone: summary.tone });
							continue;
						}
					}
				}
				summaries.push(fallbackQuota(key, label, now));
			}

			// 2. Registered provider-key quotas (Command Code, OpenRouter, OpenCode Go, MiniMax, Kimi, Z.ai, Vercel).
			const readings = await readProviders().catch(() => [] as ProviderQuotaReading[]);
			for (const reading of readings) {
				const key = `provider:${reading.provider}`;
				if (reading.unknownReason === null) {
					const summary = summarizeProviderQuota(reading);
					const atMs = quotaTime(reading.capturedAt, now);
					rememberGoodQuota(key, { label: reading.label, ...summary }, atMs);
					if (now - atMs < QUOTA_GOOD_TTL_MS) {
						summaries.push({ label: reading.label, detail: summary.detail, tone: summary.tone });
					} else {
						summaries.push(fallbackQuota(key, reading.label, now));
					}
					continue;
				}
				const special = quotaSpecialFailure(reading.label, reading.unknownReason);
				if (special) {
					summaries.push(special);
					continue;
				}
				// A provider with a live reader is shown even when it could not be read: its failure is the row.
				if (/sin lector de cuota público/i.test(reading.unknownReason) && reading.provider !== "opendesign") continue;
				if (quotaPassingFailure(reading.unknownReason)) {
					summaries.push(fallbackQuota(key, reading.label, now));
					continue;
				}
				const reason = redactSecretsInText(reading.unknownReason.replace(/\s+/g, " ").trim());
				summaries.push({ label: reading.label, detail: reason.length > 64 ? `${reason.slice(0, 63)}…` : reason, tone: "warn" });
			}
			return summaries;
		},
		runs: (terminalId) => {
			let names: string[];
			try {
				names = readdirSync(IDU_SESSIONS_DIR);
			} catch {
				return [];
			}
			const found: PodaRunInfo[] = [];
			const owner = `poda-terminal:${terminalId}:`;
			// The name carries the time, so only the latest are opened; who owns a run is what its record says.
			const since = Date.now() - 24 * 3_600_000;
			if (runOwners.size > 2_000) runOwners.clear();
			if (endedRuns.size > 2_000) endedRuns.clear();
			for (const name of names.filter((candidate) => candidate.startsWith("IDU-") && candidate.endsWith(".json")).sort().reverse().slice(0, 400)) {
				const started = name.endsWith(".json") ? runStart(name) : null;
				if (started === null || started < since) continue;
				// This is asked all the time: a run of another screen is not opened again, and one that ended only if its record changed.
				const knownOwner = runOwners.get(name);
				if (knownOwner !== undefined && !knownOwner.startsWith(owner)) continue;
				const stamp = stampOf(join(IDU_SESSIONS_DIR, name));
				const known = endedRuns.get(name);
				if (known && stamp !== null && known.stamp === stamp) {
					found.push(known.run);
					continue;
				}
				const record = manager().getStatus(name.slice(0, -".json".length));
				if (!record) continue;
				const parent = record.request.parentOrchestrator;
				runOwners.set(name, typeof parent === "string" ? parent : "");
				if (typeof parent !== "string" || !parent.startsWith(owner)) continue;
				const cost = record.usage?.reportedCostUsd;
				const run: PodaRunInfo = {
					runId: record.runId,
					slot: record.request.profile,
					harness: record.profile.harness,
					model: [record.profile.provider, record.profile.model].filter(Boolean).join("/"),
					status: record.status,
					startedAt: record.startedAt,
					turnId: parent.slice(owner.length) || null,
					bytes: record.bytesEmitted ?? 0,
					costUsd: typeof cost === "number" ? cost : null,
					tokens: record.status === "running" || record.status === "pending" ? liveTokens(record) : podaRunTokens(record.profile.harness, record.usage),
					pids: [record.pid, record.runnerPid].filter((pid): pid is number => typeof pid === "number"),
					lastActivityAt: record.status === "running" || record.status === "pending" ? lastActivityOf(record) : null,
				};
				if (stamp !== null && run.status !== "running" && run.status !== "pending") endedRuns.set(name, { stamp, run });
				found.push(run);
			}
			return found.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 100);
		},
		runOutput: (runId) => {
			const record = manager().getStatus(runId);
			if (!record) return { status: "desconocida", text: "No encuentro esta ejecución.", progress: null };
			// Only the logs that idu-pi keeps for runs: a record that points elsewhere is not a reason to read that file.
			const raw = isSafeLogPath(record.logPath) && /\.log$/.test(record.logPath) && resolve(record.logPath).startsWith(`${resolve(IDU_LOGS_DIR)}${sep}`) ? redactSecretsInText(readBounded(record.logPath, "end", 400_000).text) : "";
			const text = raw ? extractCleanSummary(raw, record.profile.harness) : "";
			const done = record.status !== "running" && record.status !== "pending";
			return {
				status: record.status,
				activity: raw ? runActivity(raw) : [],
				progress: raw ? runProgress(raw) : null,
				text: text || (done ? redactSecretsInText(record.resultSummary ?? "(sin respuesta)") : `(sin respuesta todavía: ${record.bytesEmitted ?? 0} bytes emitidos)`),
			};
		},
		stopRuns: async (runIds, { byUser = false } = {}) => {
			const outcomes = await Promise.all(
				runIds.map(async (runId) => {
					const record = manager().getStatus(runId);
					if (!record || (record.status !== "running" && record.status !== "pending")) return null;
					if (byUser) markUserStop(runId);
					const outcome = await endRun({ read: () => manager().getStatus(runId), confirmMs: STOP_RUNS_MS });
					if (byUser) settleUserStop(runId, outcome);
					return outcome === "unconfirmed" ? runId : null;
				}),
			);
			return outcomes.filter((runId): runId is string => runId !== null);
		},
		changes: async (workingDir) => {
			const status = await runCapture("git", gitLooking(workingDir, "status", "--porcelain=v1", "-z", "-uall"), workingDir, 15_000);
			if (status.code !== 0) throw new Error(status.err.trim() || "git no pudo leer el estado");
			// With nothing changed there is nothing to count.
			if (status.out === "") return [];
			// Nul-separated, so that a name with spaces, arrows or quotes is a name. A rename carries two names.
			const counts = new Map<string, { added: number | null; removed: number | null }>();
			const numstat = await runCapture("git", gitLooking(workingDir, "diff", "HEAD", "--no-ext-diff", "--no-textconv", "--numstat", "-z"), workingDir, 15_000);
			if (numstat.code !== 0) throw new Error(numstat.err.trim() || "git no pudo contar los cambios");
			const stat = numstat.out.split("\0");
			for (let at = 0; at < stat.length; at++) {
				const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(stat[at] ?? "");
				if (!match) continue;
				let path = match[3]!;
				if (path === "") {
					path = stat[at + 2] ?? "";
					at += 2;
				}
				counts.set(path, { added: match[1] === "-" ? null : Number(match[1]), removed: match[2] === "-" ? null : Number(match[2]) });
			}
			const records = status.out.split("\0");
			const changes: PodaChange[] = [];
			for (let at = 0; at < records.length && changes.length < 300; at++) {
				const record = records[at]!;
				if (record.length < 4) continue;
				const code = record.slice(0, 2);
				if (code.includes("R") || code.includes("C")) at += 1;
				const path = record.slice(3);
				changes.push({ status: code.trim() || "?", path, ...(counts.get(path) ?? { added: null, removed: null }) });
			}
			return changes;
		},
		diff: async (workingDir, path) => {
			const tracked = await runCapture("git", gitLooking(workingDir, "diff", "HEAD", "--no-ext-diff", "--no-textconv", "--", path), workingDir, 15_000);
			let text = tracked.out;
			if (!text.trim()) {
				// A new file has no diff against HEAD: its beginning is the change. A link or a device is not read.
				const read = readBounded(join(workingDir, path), "start", 200_000);
				text = read.text ? read.text.split("\n").map((line) => `+${line}`).join("\n") : "(sin cambios que mostrar)";
			}
			const lines = text.split("\n");
			return redactSecretsInText(lines.length > MAX_DIFF_LINES ? `${lines.slice(0, MAX_DIFF_LINES).join("\n")}\n… ${lines.length - MAX_DIFF_LINES} líneas más` : text);
		},
		list: async (kind, workingDir) => {
			const [command, args]: [string, string[]] = kind === "ramas" ? ["git", [...gitLooking(workingDir, "branch", "-vv", "--sort=-committerdate")]] : ["gh", [kind === "issues" ? "issue" : "pr", "list", "--limit", "25"]];
			const result = await runCapture(command, args, workingDir, 30_000);
			if (result.code !== 0 && !result.out.trim()) return command === "gh" ? `No pude leer GitHub con gh: ${result.err.trim() || "¿está instalado y con sesión?"}` : `git falló: ${result.err.trim()}`;
			const lines = result.out.split("\n").filter(Boolean).slice(0, 40);
			return lines.length > 0 ? lines.join("\n") : kind === "ramas" ? "Sin ramas." : kind === "issues" ? "Sin issues abiertos." : "Sin pull requests abiertos.";
		},
		cliSessions: (cli, workingDir) => {
			if (cli !== "claude") return [];
			const dir = claudeProjectDir(workingDir, home);
			let names: string[];
			try {
				names = readdirSync(dir).filter((name) => name.endsWith(".jsonl") && SESSION_ID.test(name.slice(0, -6)));
			} catch {
				return [];
			}
			return names
				.map((name) => ({ name, stat: statSync(join(dir, name)) }))
				.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
				.slice(0, 40)
				.map(({ name, stat }) => {
					const records = readClaudeLines(join(dir, name), "start", 200_000);
					const cwd = records.find((record) => typeof record.cwd === "string")?.cwd as string | undefined;
					// Two folders can share a name once their symbols are dashes: the transcript has to say that it belongs to this one.
					if (cwd === undefined || !sameFolder(cwd, workingDir)) return null;
					const summary = records.find((record) => record.type === "summary" && typeof record.summary === "string");
					const first = records.find((record) => record.type === "user" && claudeMessageText(record) !== null);
					const title = (summary?.summary as string | undefined) ?? (first ? claudeMessageText(first) : null) ?? "(sin título)";
					const entry = records.find((record) => typeof record.entrypoint === "string")?.entrypoint;
					return { id: name.slice(0, -6), modifiedAt: new Date(stat.mtimeMs).toISOString(), title: redactSecretsInText(title.replace(/\s+/g, " ").slice(0, 90)), bytes: stat.size, origin: entry === "sdk-cli" ? ("sdk" as const) : ("cli" as const) };
				})
				.filter((session): session is PodaCliSession => session !== null);
		},
		sessionTail: (cli, id, workingDir) => {
			if (cli !== "claude" || !SESSION_ID.test(id)) return [];
			const path = join(claudeProjectDir(workingDir, home), `${id}.jsonl`);
			const owner = readClaudeLines(path, "start", 200_000).find((record) => typeof record.cwd === "string")?.cwd as string | undefined;
			if (owner === undefined || !sameFolder(owner, workingDir)) return [];
			return trimSessionMessages(
				readClaudeLines(join(claudeProjectDir(workingDir, home), `${id}.jsonl`), "end", 2_000_000).flatMap((record): PodaSessionMessage[] => {
					const text = record.type === "user" || record.type === "assistant" ? claudeMessageText(record) : null;
					return text ? [{ role: record.type as "user" | "assistant", text: redactSecretsInText(text) }] : [];
				}),
			);
		},
		copy: async (text) => {
			const clipboard = process.platform === "win32" ? [PODA_POWERSHELL_PATH, ["-NoProfile", "-NonInteractive", "-Command", "Set-Clipboard -Value (Get-Content -Raw -Encoding UTF8 -LiteralPath $env:PODA_CLIP)"]] : process.platform === "darwin" ? ["pbcopy", []] : ["xclip", ["-selection", "clipboard"]];
			const dir = mkdtempSync(join(tmpdir(), "poda-clip-"));
			try {
				const file = join(dir, "texto.txt");
				writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
				return await new Promise<boolean>((finish) => {
					const child = spawn(clipboard[0] as string, clipboard[1] as string[], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env: { ...process.env, PODA_CLIP: file } });
					child.once("error", () => finish(false));
					child.once("close", (code) => finish(code === 0));
					if (process.platform !== "win32") child.stdin!.end(text);
					else child.stdin!.end();
				});
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	};
}
