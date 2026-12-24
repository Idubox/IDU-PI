/**
 * `idu-pi setup compatibility`: can this machine produce video, music and voice
 * artifacts right now (#733)?
 *
 * `--check` is read-only: two local HTTP probes (voicebox 17493, Lofi Live AI
 * 5180) and the video toolchain probe. `--full` additionally starts the local
 * engines it can find, detached, waits for them to answer, and names the
 * concrete blocker for anything still down. Nothing is installed.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getIduHome } from "./config-defaults.js";
import { killRecordedProcess } from "./poda/terminal/process-kill.js";
import { askStartTime, type ProcessStart } from "./process-start.js";
import { probeVideoToolchain } from "./video-binaries.js";

export type Subsystem = "video" | "music" | "voice";
export type CompatStatus = "ready" | "degraded" | "missing";
export const SUBSYSTEMS: Subsystem[] = ["video", "music", "voice"];

export const VOICEBOX_PORT = 17493;
export const LOFI_PORT = 5180;

export interface CompatCheck {
	name: string;
	ok: boolean;
	detail: string;
}

export interface SubsystemReport {
	status: CompatStatus;
	reason: string;
	checks: CompatCheck[];
	/** What `--full` runs (or would run) to bring this subsystem up, when it can. */
	start: string | null;
	/** Set by `--full`: started, already_running, dry_run, not_startable, start_failed. */
	action?: string;
}

export type CompatReport = Record<Subsystem, SubsystemReport>;

export interface VideoProbeSummary {
	ffmpeg: string | null;
	ffprobe: string | null;
	playwright: string | null;
	engines: Record<string, boolean>;
}

export interface LaunchSpec {
	command: string;
	args: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	display: string;
}

export interface CompatDeps {
	/** True when an HTTP GET answers with a 2xx status. */
	httpOk(url: string): Promise<boolean>;
	probeVideo(): VideoProbeSummary;
	env: NodeJS.ProcessEnv;
	home: string;
	platform: NodeJS.Platform;
	exists(path: string): boolean;
	readText(path: string): string | null;
	listDirs(path: string): string[];
	/** Starts a long-running process detached from idu-pi, logging to `logPath`; resolves its pid, rejects when it cannot spawn. */
	launch(spec: LaunchSpec, logPath: string): Promise<number | undefined>;
	/** Stops a process tree this module started. */
	kill(pid: number): void | Promise<void>;
	/** Exclusive start lock per subsystem, so two `--full` runs never launch the same engine twice. False when held. */
	acquireLock(name: Subsystem, ttlMs: number): boolean;
	releaseLock(name: Subsystem): void;
	sleep(ms: number): Promise<void>;
	logDir: string;
}

export interface CompatOptions {
	full?: boolean;
	dryRun?: boolean;
	only?: Subsystem[];
	/** Seconds to wait for a started engine to answer. */
	waitSeconds?: Partial<Record<Subsystem, number>>;
}

export function defaultCompatDeps(projectRoot: string = process.cwd()): CompatDeps {
	const started = new Map<number, ProcessStart | null>();
	return {
		httpOk: async (url) => {
			try {
				const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
				return res.ok;
			} catch {
				return false;
			}
		},
		probeVideo: () => {
			// The probe imports Python modules to read versions; keep it from writing __pycache__.
			const previous = process.env.PYTHONDONTWRITEBYTECODE;
			process.env.PYTHONDONTWRITEBYTECODE = "1";
			let p: ReturnType<typeof probeVideoToolchain>;
			try {
				p = probeVideoToolchain(projectRoot);
			} finally {
				if (previous === undefined) delete process.env.PYTHONDONTWRITEBYTECODE;
				else process.env.PYTHONDONTWRITEBYTECODE = previous;
			}
			return {
				ffmpeg: p.ffmpeg.path,
				ffprobe: p.ffprobe.path,
				playwright: p.playwright.entry,
				engines: {
					hyperframes: Boolean(p.iduframe.cli),
					remotion: Boolean(p.remotion.cli),
					blender: Boolean(p.blender.path),
					manim: Boolean(p.manim.version),
				},
			};
		},
		env: process.env,
		home: homedir(),
		platform: process.platform,
		exists: existsSync,
		readText: (path) => {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return null;
			}
		},
		listDirs: (path) => {
			try {
				return readdirSync(path).filter((name) => statSync(join(path, name)).isDirectory());
			} catch {
				return [];
			}
		},
		launch: (spec, logPath) =>
			new Promise((resolveLaunch, rejectLaunch) => {
				mkdirSync(join(logPath, ".."), { recursive: true });
				const fd = openSync(logPath, "a");
				const child = spawn(spec.command, spec.args, {
					cwd: spec.cwd,
					env: spec.env ?? process.env,
					detached: true,
					stdio: ["ignore", fd, fd],
					windowsHide: true,
				});
				child.once("error", (err) => {
					closeSync(fd);
					rejectLaunch(err);
				});
				child.once("spawn", () => {
					closeSync(fd);
					child.unref();
					const pid = child.pid;
					if (pid === undefined) return resolveLaunch(undefined);
					void askStartTime(pid).then((began) => {
						started.set(pid, began);
						resolveLaunch(pid);
					});
				});
			}),
		kill: async (pid) => {
			await killRecordedProcess(pid, started.get(pid) ?? null);
		},
		acquireLock: (name, ttlMs) => {
			const path = join(getIduHome(), "locks", `compat-${name}.lock`);
			mkdirSync(join(path, ".."), { recursive: true });
			try {
				if (Date.now() - statSync(path).mtimeMs > ttlMs) rmSync(path, { force: true });
			} catch {
				// no lock yet
			}
			try {
				writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
				return true;
			} catch {
				return false;
			}
		},
		releaseLock: (name) => rmSync(join(getIduHome(), "locks", `compat-${name}.lock`), { force: true }),
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		logDir: join(getIduHome(), "logs"),
	};
}

/** Voicebox checkout candidates, in the same order `voz_validator.discover_stt_python` uses. */
export function voiceboxCandidates(deps: Pick<CompatDeps, "env" | "home" | "listDirs">): string[] {
	const out: string[] = [];
	if (deps.env.VOICEBOX_DIR) out.push(deps.env.VOICEBOX_DIR);
	out.push(join(deps.home, "voicebox"), join(deps.home, "Desktop", "voicebox"), join(deps.home, "Escritorio", "voicebox"));
	for (const onedrive of deps.listDirs(deps.home).filter((d) => d.startsWith("OneDrive"))) {
		for (const desktop of deps.listDirs(join(deps.home, onedrive))) {
			const base = join(deps.home, onedrive, desktop);
			out.push(join(base, "voicebox"));
			for (const sub of deps.listDirs(base).filter((s) => s.toLowerCase().endsWith("proyectos"))) out.push(join(base, sub, "voicebox"));
		}
	}
	return out;
}

/** How to start voicebox: the checkout's own launcher wins, since it carries the model cache env. */
export function voiceLaunch(deps: CompatDeps): { spec: LaunchSpec | null; blocker: string } {
	const checkout = voiceboxCandidates(deps).find((dir) => deps.exists(join(dir, "backend")));
	if (!checkout) {
		return { spec: null, blocker: "no voicebox checkout found (set VOICEBOX_DIR to the folder that contains backend/)" };
	}
	const win = deps.platform === "win32";
	for (const launcher of win ? ["arrancar-backend.bat", "start-backend.bat"] : ["start-backend.sh"]) {
		const path = join(checkout, launcher);
		if (deps.exists(path)) {
			return {
				spec: win
					? { command: deps.env.ComSpec ?? "cmd.exe", args: ["/d", "/c", path], cwd: checkout, display: `"${path}"` }
					: { command: "sh", args: [path], cwd: checkout, display: `sh "${path}"` },
				blocker: "",
			};
		}
	}
	const python = join(checkout, win ? ".venv/Scripts/python.exe" : ".venv/bin/python");
	if (!deps.exists(python)) return { spec: null, blocker: `${checkout} has no .venv; run its backend installer first` };
	const args = ["-m", "backend.main", "--port", String(VOICEBOX_PORT)];
	if (deps.env.VOICEBOX_DATA) args.push("--data-dir", deps.env.VOICEBOX_DATA);
	return { spec: { command: python, args, cwd: checkout, display: `"${python}" ${args.join(" ")}` }, blocker: "" };
}

export function musicLaunch(deps: CompatDeps): { spec: LaunchSpec | null; blocker: string } {
	const engine = deps.env.LOFI_ENGINE;
	if (!engine) return { spec: null, blocker: "LOFI_ENGINE is not set (the Lofi Live AI checkout with src/main.ts)" };
	if (!deps.exists(join(engine, "package.json"))) return { spec: null, blocker: `LOFI_ENGINE=${engine} has no package.json` };
	if (!deps.exists(join(engine, "node_modules"))) return { spec: null, blocker: `${engine} has no node_modules; run npm install there first` };
	const args = ["vite", "--port", String(LOFI_PORT), "--strictPort"];
	const win = deps.platform === "win32";
	return {
		spec: {
			command: win ? (deps.env.ComSpec ?? "cmd.exe") : "npx",
			args: win ? ["/d", "/c", "npx", ...args] : args,
			cwd: engine,
			display: `cd "${engine}" && npx ${args.join(" ")}`,
		},
		blocker: "",
	};
}

/** The music-composition skill configures the composer with `~/.commandcode/auth.json` -> `nan.key`; another provider's key does not help it. */
function composerKeyPresent(deps: CompatDeps): boolean {
	const text = deps.readText(join(deps.home, ".commandcode", "auth.json"));
	if (!text) return false;
	try {
		const auth = JSON.parse(text) as { nan?: { key?: unknown } };
		return typeof auth.nan?.key === "string" && auth.nan.key.length > 0;
	} catch {
		return false;
	}
}

function checkVideo(deps: CompatDeps): SubsystemReport {
	const v = deps.probeVideo();
	const checks: CompatCheck[] = [
		{ name: "ffmpeg", ok: Boolean(v.ffmpeg), detail: v.ffmpeg ?? "not found" },
		{ name: "ffprobe", ok: Boolean(v.ffprobe), detail: v.ffprobe ?? "not found" },
		{ name: "playwright", ok: Boolean(v.playwright), detail: v.playwright ?? "not found (npm i playwright && npx playwright install chromium)" },
		...Object.entries(v.engines).map(([name, ok]) => ({ name: `engine:${name}`, ok, detail: ok ? "available" : "not installed" })),
	];
	const engines = Object.entries(v.engines).filter(([, ok]) => ok).map(([n]) => n);
	if (!v.ffmpeg || !v.ffprobe) return { status: "missing", reason: "ffmpeg/ffprobe not found: no render path can encode a video", checks, start: null };
	if (!v.playwright) return { status: "degraded", reason: "Playwright not found: the delivery render (render_frames.mjs) cannot capture frames", checks, start: null };
	const missingEngines = Object.entries(v.engines).filter(([, ok]) => !ok).map(([n]) => n);
	return {
		status: "ready",
		reason: `delivery render path available; engines: ${engines.join(", ") || "HTML only"}${missingEngines.length ? ` (not installed: ${missingEngines.join(", ")})` : ""}`,
		checks,
		start: null,
	};
}

async function checkMusic(deps: CompatDeps): Promise<SubsystemReport> {
	const up = await deps.httpOk(`http://127.0.0.1:${LOFI_PORT}`);
	const launch = musicLaunch(deps);
	const key = composerKeyPresent(deps);
	const checks: CompatCheck[] = [
		{ name: `port ${LOFI_PORT}`, ok: up, detail: up ? "Lofi Live AI answers" : "no answer" },
		{ name: "engine checkout", ok: Boolean(launch.spec), detail: launch.spec ? (deps.env.LOFI_ENGINE as string) : launch.blocker },
		{ name: "composer credential", ok: key, detail: key ? "nan.key present in ~/.commandcode/auth.json" : "no nan.key in ~/.commandcode/auth.json (the composer the skill configures)" },
	];
	const start = launch.spec?.display ?? null;
	if (!up) {
		return launch.spec
			? { status: "degraded", reason: `Lofi Live AI is not running on ${LOFI_PORT}; start it with \`idu-pi setup compatibility --music --full\``, checks, start }
			: { status: "missing", reason: `Lofi Live AI is not running and cannot be started: ${launch.blocker}`, checks, start };
	}
	if (!key) return { status: "degraded", reason: "engine is up but no composer key: renders would fall back to the procedural core, which is not a song", checks, start };
	return { status: "ready", reason: `Lofi Live AI answers on 127.0.0.1:${LOFI_PORT}`, checks, start };
}

async function checkVoice(deps: CompatDeps): Promise<SubsystemReport> {
	const up = await deps.httpOk(`http://127.0.0.1:${VOICEBOX_PORT}/health`);
	const launch = voiceLaunch(deps);
	const checks: CompatCheck[] = [
		{ name: `port ${VOICEBOX_PORT}`, ok: up, detail: up ? "voicebox /health answers" : "no answer" },
		{ name: "voicebox checkout", ok: Boolean(launch.spec), detail: launch.spec ? launch.spec.cwd : launch.blocker },
	];
	const start = launch.spec?.display ?? null;
	if (up) return { status: "ready", reason: `voicebox answers on 127.0.0.1:${VOICEBOX_PORT}`, checks, start };
	return launch.spec
		? { status: "degraded", reason: `voicebox is not running on ${VOICEBOX_PORT}; start it with \`idu-pi setup compatibility --voice --full\``, checks, start }
		: { status: "missing", reason: `voicebox is not running and cannot be started: ${launch.blocker}`, checks, start };
}

async function waitFor(deps: CompatDeps, url: string, seconds: number): Promise<boolean> {
	for (let waited = 0; waited <= seconds; waited += 2) {
		if (await deps.httpOk(url)) return true;
		if (waited < seconds) await deps.sleep(2000);
	}
	return false;
}

async function bringUp(
	name: "music" | "voice",
	report: SubsystemReport,
	deps: CompatDeps,
	options: CompatOptions,
	recheck: () => Promise<SubsystemReport>,
): Promise<SubsystemReport> {
	const portUp = report.checks[0].ok;
	if (portUp) return { ...report, action: "already_running" };
	const launch = name === "music" ? musicLaunch(deps) : voiceLaunch(deps);
	if (!launch.spec) return { ...report, action: "not_startable", reason: `cannot start ${name}: ${launch.blocker}` };
	if (options.dryRun) return { ...report, action: "dry_run", reason: `would start: ${launch.spec.display}` };
	const url = name === "music" ? `http://127.0.0.1:${LOFI_PORT}` : `http://127.0.0.1:${VOICEBOX_PORT}/health`;
	const seconds = options.waitSeconds?.[name] ?? (name === "music" ? 60 : 120);
	if (!deps.acquireLock(name, (seconds + 30) * 1000)) {
		return { ...report, action: "start_in_progress", reason: `another \`setup compatibility --full\` is already starting ${name}; check again in a moment` };
	}
	try {
		const logPath = join(deps.logDir, `compat-${name}.log`);
		let pid: number | undefined;
		try {
			pid = await deps.launch(launch.spec, logPath);
		} catch (err) {
			return { ...report, action: "start_failed", reason: `could not launch ${launch.spec.display}: ${err instanceof Error ? err.message : String(err)}` };
		}
		if (!(await waitFor(deps, url, seconds))) {
			// Do not leave a process behind that might come up later unnoticed.
			if (pid !== undefined) await deps.kill(pid);
			return {
				...report,
				action: "start_failed",
				reason: `started \`${launch.spec.display}\` but ${url} did not answer within ${seconds}s; stopped it again. See ${logPath}`,
			};
		}
		return { ...(await recheck()), action: "started" };
	} finally {
		deps.releaseLock(name);
	}
}

export async function runCompatibility(deps: CompatDeps = defaultCompatDeps(), options: CompatOptions = {}): Promise<Partial<CompatReport>> {
	const only = options.only?.length ? options.only : SUBSYSTEMS;
	const out: Partial<CompatReport> = {};
	if (only.includes("video")) out.video = checkVideo(deps);
	if (only.includes("music")) {
		const report = await checkMusic(deps);
		out.music = options.full ? await bringUp("music", report, deps, options, () => checkMusic(deps)) : report;
	}
	if (only.includes("voice")) {
		const report = await checkVoice(deps);
		out.voice = options.full ? await bringUp("voice", report, deps, options, () => checkVoice(deps)) : report;
	}
	return out;
}

export function formatCompatibility(report: Partial<CompatReport>): string {
	const lines: string[] = [];
	for (const name of SUBSYSTEMS) {
		const r = report[name];
		if (!r) continue;
		lines.push(`${name.padEnd(5)}  ${r.status.padEnd(8)}  ${r.reason}${r.action ? ` [${r.action}]` : ""}`);
		for (const c of r.checks) if (!c.ok) lines.push(`         - ${c.name}: ${c.detail}`);
	}
	return lines.join("\n");
}
