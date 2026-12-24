/**
 * PODA terminal — updates of what PODA uses: the CLIs, their MCP servers, the idu-pi family and the apps they need.
 *
 * idu-pi finds them (`idu-pi updates`), checks a new version against what it passes to each CLI (`--preview`) and reads its release
 * notes (`--notes`); PODA only shows them and applies them. An update is applied only through one of the three exact commands that idu-pi
 * emits (npm install -g, winget upgrade, idu-pi update), each bound to its own item, and never while a process is using what it
 * replaces: like Windows, it waits until nobody uses it. Automatic mode applies only what idu-pi found compatible.
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { unwrapCmdExecutable } from "../../cmdline.js";

export interface PodaInstalledCapability {
	readonly state: "works" | "not-operational" | "not-checked";
	readonly reason: string;
}

export interface PodaUpdateItem {
	readonly id: string;
	readonly name: string;
	readonly kind: string;
	readonly source: string;
	readonly installed: string | null;
	readonly latest: string | null;
	readonly updateAvailable: boolean | null;
	readonly usedBy: readonly string[];
	/** The command that idu-pi says applies it, or null when it is done by hand. */
	readonly update: readonly string[] | null;
	readonly status: string;
	readonly notesUrl: string | null;
	readonly notes: readonly string[];
	/** Functional state of the installed CLI, read from its saved capability report. */
	readonly capability?: PodaInstalledCapability;
}

export interface PodaUpdateFeed {
	readonly items: readonly PodaUpdateItem[];
	readonly tracked: number;
	readonly checkedAt: string;
}

export type PodaUpdateVerdict = "compatible" | "review" | "unchecked";

export interface PodaProcess {
	readonly pid: number;
	readonly name: string;
	readonly exePath: string;
	readonly commandLine: string;
}

/** One of the three commands that PODA runs, checked against its item. */
export type PodaUpdatePlan =
	| { readonly kind: "npm"; readonly args: readonly string[] }
	| { readonly kind: "winget"; readonly args: readonly string[] }
	| { readonly kind: "idu-pi"; readonly flag: string };

export interface PodaUpdatesPort {
	check(): Promise<PodaUpdateFeed>;
	notes(id: string): Promise<string>;
	/** `to` is the version that idu-pi checked: a verdict about another one is not taken. */
	preview(id: string): Promise<{ readonly verdict: PodaUpdateVerdict; readonly reason: string; readonly to: string | null }>;
	processes(): Promise<readonly PodaProcess[]>;
	run(plan: PodaUpdatePlan): Promise<{ readonly ok: boolean; readonly output: string }>;
	load(): { readonly feed: PodaUpdateFeed | null; readonly auto: boolean };
	save(state: { readonly feed: PodaUpdateFeed | null; readonly auto: boolean }): void;
	/** What was applied, one line each, so that every update leaves a trace. */
	log(entry: Record<string, unknown>): void;
}

const WINGET_TAIL = Object.freeze(["--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"]);
const FAMILY = new Set(["idu-pi", "gentle-ai", "engram"]);
const NPM_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
/** An exact version: a tag (`latest`, `next`) or a range (`1.2`) would let the installer pick one that nobody checked. */
const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** winget numbers its versions its own way: digits and dots. */
const WINGET_VERSION = /^\d+(?:\.\d+){1,4}$/;
const WINGET_ID = /^[A-Za-z0-9][\w.+-]{0,120}$/;
/** An id is passed to idu-pi as one argument: it has to look like one of its own. */
const ITEM_ID = /^[a-z-]+:[\w@./+-]{1,160}$/i;

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, index) => value === b[index]);

/** The command of an item, only when it is exactly the one idu-pi emits for it. Anything else is done by hand. */
export function planPodaUpdate(item: PodaUpdateItem): PodaUpdatePlan | null {
	const argv = item.update;
	if (!argv || !item.latest) return null;
	if (item.id === `npm:${item.name}` && NPM_NAME.test(item.name)) {
		if (!EXACT_VERSION.test(item.latest)) return null;
		const base = ["npm", "install", "-g", `${item.name}@${item.latest}`];
		if (same(argv, base) || same(argv, [...base, `--allow-scripts=${item.name}`])) return { kind: "npm", args: argv.slice(1) };
		return null;
	}
	if (item.id.startsWith("winget:")) {
		const id = item.id.slice("winget:".length);
		if (!WINGET_VERSION.test(item.latest)) return null;
		if (WINGET_ID.test(id) && same(argv, ["winget", "upgrade", "--id", id, ...WINGET_TAIL])) return { kind: "winget", args: argv.slice(1) };
		return null;
	}
	if (item.id === `family:${item.name}` && FAMILY.has(item.name) && EXACT_VERSION.test(item.latest)) {
		const flag = item.name === "idu-pi" ? "--idupi" : `--${item.name}`;
		if (same(argv, ["idu-pi", "update", flag])) return { kind: "idu-pi", flag };
	}
	return null;
}

/** The programs of an app installed with winget, by the start of its id. An unknown one is looked for by its name. */
const WINGET_USERS: readonly { readonly id: string; readonly test: (process: PodaProcess, exe: string, path: string) => boolean }[] = [
	{ id: "git.git", test: (_p, exe, path) => ["git", "bash", "sh", "git-bash", "git-remote-https"].includes(exe) && path.includes("/git/") },
	{ id: "github.cli", test: (_p, exe) => exe === "gh" },
	{ id: "openjs.nodejs", test: (_p, exe) => exe === "node" },
	{ id: "python.python", test: (_p, exe) => exe === "python" || exe === "pythonw" || exe === "py" },
	// The desktop app, not Claude Code: both are claude.exe.
	{ id: "anthropic.claude", test: (_p, _exe, path) => path.includes("/anthropicclaude/") || path.includes("/windowsapps/claude") },
];

const norm = (text: string): string => text.replace(/\\/g, "/").toLowerCase();

/** The processes that use what an update replaces. PODA's own process is not one of them. */
export function podaUpdateUsers(item: PodaUpdateItem, processes: readonly PodaProcess[], ownPid: number): PodaProcess[] {
	let test: (process: PodaProcess, exe: string, path: string, line: string) => boolean;
	if (item.id.startsWith("npm:")) {
		const needle = `node_modules/${item.name.toLowerCase()}/`;
		// A node whose command line could not be read (another user, an elevated one) may be running it: it counts.
		test = (_p, exe, path, line) => path.includes(needle) || line.includes(needle) || (exe === "node" && line === "");
	} else if (item.id === "family:idu-pi") {
		// Its CLI and its MCP server: the ones that the sessions of every harness keep open.
		test = (_p, _exe, _path, line) => /\/dist\/src\/(cli|mcp-server)\.js/.test(line) && !line.includes("/dist/src/poda/");
	} else if (item.id.startsWith("family:")) {
		const name = item.name.toLowerCase();
		test = (_p, exe) => exe === name;
	} else if (item.id.startsWith("winget:")) {
		const id = item.id.slice("winget:".length).toLowerCase();
		const known = WINGET_USERS.find((entry) => id.startsWith(entry.id));
		const guess = item.name.toLowerCase().split(/\s+/)[0] ?? "";
		test = known ? (p, exe, path) => known.test(p, exe, path) : (_p, exe) => guess.length > 1 && exe === guess;
	} else {
		return [];
	}
	return processes.filter((process) => {
		if (process.pid === ownPid) return false;
		const exe = norm(process.name).replace(/\.exe$/, "");
		return test(process, exe, norm(process.exePath), norm(process.commandLine));
	});
}

export type PodaUpdateState =
	| { readonly kind: "checking" }
	| { readonly kind: "verdict"; readonly verdict: PodaUpdateVerdict; readonly reason: string }
	| { readonly kind: "waiting"; readonly users: readonly string[] }
	| { readonly kind: "installing"; readonly since: string }
	| { readonly kind: "applied"; readonly version: string | null }
	| { readonly kind: "failed"; readonly reason: string };

export function podaUpdateStateText(state: PodaUpdateState | undefined): string {
	if (!state) return "";
	switch (state.kind) {
		case "checking":
			return "comprobando…";
		case "verdict":
			return state.verdict === "compatible" ? "compatible" : state.verdict === "review" ? `revisar: ${state.reason}` : "sin comprobar: idu-pi no maneja su línea de comandos";
		case "waiting":
			return `esperando: lo usa ${state.users.slice(0, 3).join(", ")}${state.users.length > 3 ? ` y ${state.users.length - 3} más` : ""}`;
		case "installing":
			return "instalando…";
		case "applied":
			return `aplicada${state.version ? ` (${state.version})` : ""}`;
		case "failed":
			return `falló: ${state.reason}`;
	}
}

export interface PodaUpdaterOptions {
	readonly ownPid?: number;
	readonly now?: () => number;
	/** How old the last check may be before a new one, at the start and while PODA is open. Default 4 h. */
	readonly refreshMs?: number;
	/** How often what waits is looked at again. Default 2 min. */
	readonly recheckMs?: number;
}

const DEFAULT_REFRESH_MS = 4 * 60 * 60 * 1000;
const DEFAULT_RECHECK_MS = 2 * 60 * 1000;
const shortError = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 300);

/**
 * The updates while PODA is open: the last list, the state of each item, and the queue of what waits to be applied. One install at a
 * time; what is in use waits, and is looked at again every few minutes. It says what happened through `onEvent`, and asks to be drawn
 * again through `onChange`.
 */
const isPending = (item: PodaUpdateItem): boolean => item.updateAvailable === true || item.status === "broken" || item.capability?.state === "not-operational";

export class PodaUpdater {
	public feed: PodaUpdateFeed | null = null;
	public auto = false;
	public checking = false;
	private readonly states = new Map<string, PodaUpdateState>();
	/** The version each state and each queued item is about. A state never passes to another version. */
	private readonly versions = new Map<string, string | null>();
	/** Ids to apply as soon as nothing uses them, in the order in which they were asked for, each with the version that was asked for. */
	private readonly queue: string[] = [];
	/** The one pass that looks at the processes and installs. Everything that installs goes through it, so two never overlap. */
	private draining: Promise<void> | null = null;
	/** The name of what is being installed now. */
	public busyWith: string | null = null;
	private lastRecheck = 0;
	/** Checks that failed in a row, and when PODA may try by itself again. What the user asks for does not wait. */
	private failures = 0;
	private retryAt = 0;
	/** Each read of the list is numbered when it starts: one that started earlier never replaces one that started later. */
	private feedSeq = 0;
	private takenSeq = 0;
	/** Each preview is numbered: only the last one asked for an item may set its state. */
	private previewSeq = 0;
	private readonly previewOf = new Map<string, number>();
	/** What automatic mode put in the queue; turning it off takes these out, not what the user asked for. */
	private readonly autoQueued = new Set<string>();
	private timer: NodeJS.Timeout | null = null;
	private stopped = false;
	private readonly now: () => number;
	private readonly ownPid: number;
	private readonly refreshMs: number;
	private readonly recheckMs: number;

	public constructor(
		private readonly port: PodaUpdatesPort,
		private readonly onEvent: (text: string, kind: "system" | "error") => void,
		private readonly onChange: () => void,
		options: PodaUpdaterOptions = {},
	) {
		this.now = options.now ?? Date.now;
		this.ownPid = options.ownPid ?? process.pid;
		this.refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
		this.recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS;
		try {
			const saved = port.load();
			this.feed = saved.feed;
			this.auto = saved.auto;
		} catch {
			// Without a saved list, the first check makes one.
		}
	}

	/** Checks when the last list is old, and then looks once a minute at what is due. */
	public start(): void {
		if (this.timer || this.stopped) return;
		this.timer = setInterval(() => void this.tick(), 60_000);
		this.timer.unref();
		void this.tick();
	}

	/** Nothing new starts after this. A pass that is installing goes on to its end: see `idle`. */
	public stop(): void {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** Resolves when no pass is running. An install is never cut halfway. */
	public async idle(): Promise<void> {
		while (this.draining) await this.draining;
	}

	/** True while a pass may still start an install or is running one: quitting has to wait for it. */
	public get working(): boolean {
		return this.draining !== null;
	}

	public pending(): readonly PodaUpdateItem[] {
		return (this.feed?.items ?? []).filter(isPending);
	}

	public state(id: string): PodaUpdateState | undefined {
		return this.states.get(id);
	}

	public item(id: string): PodaUpdateItem | undefined {
		return this.feed?.items.find((item) => item.id === id);
	}

	public queued(id: string): boolean {
		return this.queue.includes(id);
	}

	public async tick(): Promise<void> {
		if (this.stopped) return;
		const now = this.now();
		const age = this.feed ? now - Date.parse(this.feed.checkedAt) : Number.POSITIVE_INFINITY;
		if (!this.checking && !(age < this.refreshMs) && now >= this.retryAt) await this.check(true);
		if (this.queue.length > 0 && now - this.lastRecheck >= this.recheckMs) await this.drain();
	}

	/** Reads the list again. `quiet` is the check that PODA makes by itself: it says only what changed. */
	public async check(quiet = false): Promise<void> {
		if (this.checking || this.stopped) return;
		this.checking = true;
		this.onChange();
		const before = new Set(this.pending().map((item) => `${item.id}@${item.latest}`));
		try {
			await this.read();
			this.failures = 0;
			this.retryAt = 0;
			const fresh = this.pending().filter((item) => !before.has(`${item.id}@${item.latest}`));
			if (!quiet || fresh.length > 0) this.onEvent(`Actualizaciones: ${this.pending().length} pendientes de ${this.feed!.tracked} cosas que usa PODA.${quiet && fresh.length ? ` Nuevas: ${fresh.map((item) => item.name).join(", ")}.` : ""} /actualizaciones para verlas.`, "system");
		} catch (err) {
			// Each try starts npm, winget and git: without network, one a minute is work for nothing.
			this.failures += 1;
			this.retryAt = this.now() + Math.min(this.refreshMs, 60_000 * 2 ** this.failures);
			if (!quiet) this.onEvent(`No pude buscar actualizaciones: ${shortError(err)}`, "error");
			return;
		} finally {
			this.checking = false;
			this.onChange();
		}
		if (this.auto) await this.queueCompatible();
	}

	/** Reads the list; returns false when a read that started later was already taken. */
	private async read(): Promise<boolean> {
		const seq = ++this.feedSeq;
		const feed = await this.port.check();
		if (seq < this.takenSeq) return false;
		this.takenSeq = seq;
		this.takeFeed(feed);
		return true;
	}

	public setAuto(on: boolean): void {
		this.auto = on;
		if (!on) {
			for (const id of [...this.autoQueued]) {
				if (this.queue.includes(id)) this.forget(id);
			}
			this.autoQueued.clear();
		}
		this.save();
		this.onChange();
		this.onEvent(
			on
				? "Actualización automática: sí. Solo las que idu-pi compruebe compatibles, cada una cuando nada la esté usando. Lo demás sigue esperando tu decisión."
				: "Actualización automática: no. Lo que ella había puesto en cola salió; lo que tú pediste sigue esperando a que lo suelten.",
			"system",
		);
		if (on) void this.queueCompatible();
	}

	public async notes(id: string): Promise<string> {
		const item = this.item(id);
		if (!item || !ITEM_ID.test(id)) throw new Error("Esa actualización ya no está en la lista.");
		const text = await this.port.notes(id);
		return text.trim() || `No pude leer las novedades de ${item.name}${item.notesUrl ? `; están en ${item.notesUrl}` : ""}.`;
	}

	/** Asks idu-pi whether the new version still takes what PODA passes to it. The verdict is about that version only. */
	public async preview(id: string): Promise<PodaUpdateState> {
		const item = this.item(id);
		if (!item || !ITEM_ID.test(id)) throw new Error("Esa actualización ya no está en la lista.");
		const version = item.latest;
		const busy = this.states.get(id);
		if (busy && (busy.kind === "installing" || this.queue.includes(id))) return busy;
		const seq = ++this.previewSeq;
		this.previewOf.set(id, seq);
		this.setState(id, { kind: "checking" }, version);
		let state: PodaUpdateState;
		try {
			const result = await this.port.preview(id);
			// idu-pi says which version it checked: a verdict about another one says nothing about this one.
			state = result.to === version ? { kind: "verdict", verdict: result.verdict, reason: result.reason } : { kind: "failed", reason: `idu-pi comprobó ${result.to ?? "otra versión"}, no ${version ?? "?"}: búscalas de nuevo` };
		} catch (err) {
			state = { kind: "failed", reason: `no pude comprobarla: ${shortError(err)}` };
		}
		// Only the last preview asked for this item sets its state, and only if the list still says the version that was checked.
		if (this.previewOf.get(id) !== seq) return state;
		this.previewOf.delete(id);
		if (this.states.get(id)?.kind !== "checking") return state;
		if (this.item(id)?.latest === version) this.setState(id, state, version);
		else this.forget(id);
		return state;
	}

	/** The user asked for it: applied now if nothing uses it, or as soon as nothing does. */
	public async request(id: string): Promise<string> {
		const item = this.item(id);
		if (!item) return "Esa actualización ya no está en la lista: búscalas de nuevo.";
		const plan = planPodaUpdate(item);
		if (!plan) return `${item.name} se actualiza a mano${item.notes.length ? `: ${item.notes.join(" · ")}` : ""}.`;
		if (this.stopped) return "PODA se está cerrando: no empiezo instalaciones.";
		const state = this.states.get(id);
		if (state?.kind === "installing") return `${item.name} ya se está instalando.`;
		if (!this.queue.includes(id)) this.enqueue(id);
		// Asked for by the user: turning automatic mode off does not take it out.
		this.autoQueued.delete(id);
		this.lastRecheck = 0;
		await this.drain();
		const after = this.states.get(id);
		if (!after && this.queue.includes(id)) return `${item.name} queda en cola: se instala cuando termine ${this.busyWith ?? "lo que se está instalando"}.`;
		if (after?.kind === "waiting") return `${item.name} está en uso (${after.users.join(", ")}). La aplico en cuanto lo cierres: lo miro cada ${Math.round(this.recheckMs / 60_000)} min mientras PODA esté abierta.`;
		return `${item.name}: ${podaUpdateStateText(after) || "en cola"}`;
	}

	/** Takes out of the queue what was asked for; an install that started goes on. */
	public cancel(id: string): boolean {
		const index = this.queue.indexOf(id);
		if (index === -1) return false;
		this.queue.splice(index, 1);
		if (this.states.get(id)?.kind === "waiting") this.forget(id);
		this.onChange();
		return true;
	}

	private takeFeed(feed: PodaUpdateFeed): void {
		this.feed = feed;
		this.save();
		this.forgetStale();
	}

	/** A state or a place in the queue belongs to the version it was about: when the list says another one, it starts again. */
	private forgetStale(): void {
		for (const id of new Set([...this.states.keys(), ...this.queue])) {
			const state = this.states.get(id);
			if (state?.kind === "installing") continue;
			const item = this.item(id);
			if (item && item.latest === (this.versions.get(id) ?? null)) continue;
			// What was applied leaves the list; its result stays, so that it can still be said.
			if (!item && state?.kind === "applied") continue;
			this.forget(id);
		}
	}

	private forget(id: string): void {
		this.autoQueued.delete(id);
		this.states.delete(id);
		this.versions.delete(id);
		const index = this.queue.indexOf(id);
		if (index !== -1) this.queue.splice(index, 1);
		this.onChange();
	}

	private async queueCompatible(): Promise<void> {
		try {
			await this.queueCompatibleUnsafe();
		} catch (err) {
			// Called without waiting: a failure here is said, never left to end PODA.
			this.onEvent(`La actualización automática se detuvo en esta pasada: ${shortError(err)}`, "error");
		}
	}

	private async queueCompatibleUnsafe(): Promise<void> {
		for (const listed of this.pending()) {
			if (this.stopped || !this.auto) return;
			// The list may have changed while the previous one was checked.
			const item = this.item(listed.id);
			if (!item || !isPending(item)) continue;
			// Automatic mode only installs what pins its version: the npm packages. idu-pi checks no other kind.
			if (planPodaUpdate(item)?.kind !== "npm" || this.queue.includes(item.id)) continue;
			const known = this.states.get(item.id);
			if (known && known.kind !== "verdict") continue;
			const version = item.latest;
			const state = known ?? (await this.preview(item.id));
			// Asked again after the wait: the mode, the list or the verdict may have changed meanwhile.
			if (this.stopped || !this.auto) return;
			if (state.kind === "verdict" && state.verdict === "compatible" && this.states.get(item.id) === state && this.versions.get(item.id) === version && this.item(item.id)?.latest === version && !this.queue.includes(item.id)) {
				this.enqueue(item.id);
				this.autoQueued.add(item.id);
			}
		}
		this.lastRecheck = 0;
		await this.drain();
	}

	/** The one pass: started once, and whoever asks while it runs waits for the same one. */
	private drain(): Promise<void> {
		if (this.draining) return this.draining;
		if (this.queue.length === 0 || this.stopped) return Promise.resolve();
		const pass = this.pass().finally(() => {
			if (this.draining === pass) this.draining = null;
			this.busyWith = null;
			this.onChange();
		});
		this.draining = pass;
		return pass;
	}

	/** Installs, one after the other, what nothing uses. The processes are read again before each install. */
	private async pass(): Promise<void> {
		while (this.queue.length > 0 && !this.stopped) {
			this.lastRecheck = this.now();
			let processes: readonly PodaProcess[];
			try {
				processes = await this.port.processes();
				// PODA itself is always running: a list without it was not read, and nothing can be said to be free.
				if (!processes.some((process) => process.pid === this.ownPid)) throw new Error("la lista de procesos no trae ni a PODA");
			} catch (err) {
				for (const id of this.queue) this.setState(id, { kind: "waiting", users: [`no pude ver los procesos (${shortError(err)})`] });
				return;
			}
			if (this.stopped) return;
			let next: { item: PodaUpdateItem; plan: PodaUpdatePlan } | null = null;
			for (const id of [...this.queue]) {
				const item = this.item(id);
				const plan = item ? planPodaUpdate(item) : null;
				// Only the version that was asked for.
				if (!item || !plan || item.latest !== (this.versions.get(id) ?? null)) {
					this.forget(id);
					continue;
				}
				const users = podaUpdateUsers(item, processes, this.ownPid);
				if (users.length > 0) {
					this.setState(id, { kind: "waiting", users: [...new Set(users.map((user) => `${user.name} (${user.pid})`))] });
					continue;
				}
				next = { item, plan };
				break;
			}
			if (!next) return;
			this.queue.splice(this.queue.indexOf(next.item.id), 1);
			await this.install(next.item, next.plan);
		}
	}

	private async install(item: PodaUpdateItem, plan: PodaUpdatePlan): Promise<void> {
		const since = new Date(this.now()).toISOString();
		// Out of the queue, it no longer belongs to automatic mode: whatever happens next, a retry is the user's.
		this.autoQueued.delete(item.id);
		this.busyWith = item.name;
		this.setState(item.id, { kind: "installing", since });
		this.onEvent(`Instalando ${item.name} ${item.installed ?? "?"} → ${item.latest}…`, "system");
		let result: { ok: boolean; output: string };
		try {
			result = await this.port.run(plan);
		} catch (err) {
			result = { ok: false, output: shortError(err) };
		}
		this.log({ id: item.id, from: item.installed, to: item.latest, plan, ok: result.ok, auto: this.auto, at: since, output: result.output.slice(-1500) });
		if (!result.ok) {
			this.setState(item.id, { kind: "failed", reason: result.output.trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 200) ?? "sin detalle" });
			this.onEvent(`No se pudo actualizar ${item.name}: ${podaUpdateStateText(this.states.get(item.id))}`, "error");
			return;
		}
		// Applied only when the list, read again, no longer has that version pending.
		let feed: PodaUpdateFeed;
		const seq = ++this.feedSeq;
		try {
			feed = await this.port.check();
		} catch (err) {
			this.setState(item.id, { kind: "failed", reason: `el instalador terminó bien, pero no pude confirmarlo (${shortError(err)}); búscalas de nuevo` });
			return this.onEvent(`${item.name}: el instalador terminó bien, pero no pude volver a leer la lista para confirmarlo.`, "error");
		}
		// A read that started later was already taken: that one is the newer truth, and the result is judged on it.
		if (seq >= this.takenSeq) {
			this.takenSeq = seq;
			this.feed = feed;
		}
		// The same rule that lists it as pending: a broken item that is still broken was not fixed.
		const still = (this.feed?.items ?? feed.items).find((candidate) => candidate.id === item.id && isPending(candidate) && candidate.latest === item.latest);
		// The state is set before the list is taken: an install in progress is the only state that the list does not clear.
		if (still) this.setState(item.id, { kind: "failed", reason: `el instalador terminó bien, pero sigue en ${still.installed ?? "?"}` });
		else this.setState(item.id, { kind: "applied", version: item.latest });
		if (this.feed) this.takeFeed(this.feed);
		this.onEvent(still ? `${item.name}: el instalador terminó bien, pero sigue en ${still.installed ?? "?"}.` : `${item.name} quedó en ${item.latest}.`, still ? "error" : "system");
	}

	private enqueue(id: string): void {
		this.queue.push(id);
		this.versions.set(id, this.item(id)?.latest ?? null);
	}

	private setState(id: string, state: PodaUpdateState, version?: string | null): void {
		this.states.set(id, state);
		if (version !== undefined) this.versions.set(id, version);
		else if (!this.versions.has(id)) this.versions.set(id, this.item(id)?.latest ?? null);
		this.onChange();
	}

	private save(): void {
		try {
			this.port.save({ feed: this.feed, auto: this.auto });
		} catch {
			// The list is still in memory; it is only not kept for the next start.
		}
	}

	private log(entry: Record<string, unknown>): void {
		try {
			this.port.log(entry);
		} catch {
			// The result is still said on screen.
		}
	}
}

// ── the real port ───────────────────────────────────────────────────────────

function capture(command: string, args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((done) => {
		execFile(command, [...args], { encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, IDU_WORKER: undefined } }, (error, stdout, stderr) =>
			done({ ok: !error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
		);
	});
}

/** The installed idu-pi, never this checkout: what updates the machine is the tool the user installed. */
async function idupi(args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	const resolved = unwrapCmdExecutable("idu-pi", [...args]);
	return capture(resolved.command, resolved.args);
}

function parseJsonOutput(text: string): Record<string, unknown> {
	const start = text.indexOf("{");
	if (start === -1) throw new Error("idu-pi no devolvió JSON");
	return JSON.parse(text.slice(start)) as Record<string, unknown>;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/** The list comes from another process: each field is taken only with the type it must have. */
export function podaUpdateItems(value: unknown): PodaUpdateItem[] {
	if (!Array.isArray(value)) throw new Error("idu-pi no devolvió una lista de actualizaciones");
	return value.flatMap((entry): PodaUpdateItem[] => {
		if (!entry || typeof entry !== "object") return [];
		const row = entry as Record<string, unknown>;
		const id = text(row.id);
		const name = text(row.name);
		if (!id || !name || !ITEM_ID.test(id)) return [];
		const update = Array.isArray(row.update) && row.update.every((part) => typeof part === "string") ? (row.update as string[]) : null;
		const rawCapability = row.capability && typeof row.capability === "object" ? (row.capability as Record<string, unknown>) : null;
		const capabilityState =
			rawCapability?.state === "works" || rawCapability?.state === "not-operational" || rawCapability?.state === "not-checked" ? rawCapability.state : null;
		const capability: PodaInstalledCapability | undefined = capabilityState
			? { state: capabilityState, reason: text(rawCapability?.reason) ?? "" }
			: undefined;
		return [{ id, name, kind: text(row.kind) ?? "?", source: text(row.source) ?? "?", installed: text(row.installed), latest: text(row.latest), updateAvailable: typeof row.updateAvailable === "boolean" ? row.updateAvailable : null, usedBy: texts(row.usedBy), update, status: text(row.status) ?? "ok", notesUrl: text(row.notesUrl), notes: texts(row.notes), ...(capability ? { capability } : {}) }];
	});
}

const PROCESS_SCRIPT = "$ErrorActionPreference='SilentlyContinue'; @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; name = [string]$_.Name; exePath = [string]$_.ExecutablePath; commandLine = [string]$_.CommandLine } }) | ConvertTo-Json -Compress";

export function parsePodaProcesses(text: string): PodaProcess[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	const parsed = JSON.parse(trimmed) as unknown;
	const rows = Array.isArray(parsed) ? parsed : [parsed];
	return rows
		.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
		.map((row) => ({ pid: Number(row.pid), name: String(row.name ?? ""), exePath: String(row.exePath ?? ""), commandLine: String(row.commandLine ?? "") }))
		.filter((row) => Number.isInteger(row.pid) && row.pid > 0);
}

export function idupiUpdatesPort(root = join(getIduHome(), "runtime", "poda-terminal")): PodaUpdatesPort {
	const statePath = join(root, "updates.json");
	return {
		check: async () => {
			const result = await idupi(["updates", "--json"]);
			if (!result.ok && !result.stdout.trim()) throw new Error(result.stderr.trim().slice(-300) || "idu-pi updates falló");
			const parsed = parseJsonOutput(result.stdout);
			return { items: podaUpdateItems(parsed.items), tracked: typeof parsed.tracked === "number" ? parsed.tracked : 0, checkedAt: new Date().toISOString() };
		},
		notes: async (id) => {
			if (!ITEM_ID.test(id)) throw new Error("id no válido");
			const result = await idupi(["updates", "--notes", id, "--json"]);
			const parsed = parseJsonOutput(result.stdout);
			const notes = parsed.notes && typeof parsed.notes === "object" ? (parsed.notes as { text?: unknown; url?: unknown }) : {};
			return [typeof notes.text === "string" ? notes.text : "", typeof notes.url === "string" ? `\n${notes.url}` : ""].join("").trim();
		},
		preview: async (id) => {
			if (!ITEM_ID.test(id)) throw new Error("id no válido");
			const result = await idupi(["updates", "--preview", id, "--json"]);
			const preview = parseJsonOutput(result.stdout).preview as { verdict?: unknown; reason?: unknown; to?: unknown } | undefined;
			const verdict = preview?.verdict === "compatible" || preview?.verdict === "review" ? preview.verdict : "unchecked";
			return { verdict, reason: typeof preview?.reason === "string" ? preview.reason : "", to: typeof preview?.to === "string" ? preview.to : null };
		},
		processes: async () => {
			if (process.platform === "win32") {
				const result = await capture("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PROCESS_SCRIPT]);
				if (!result.ok) throw new Error(result.stderr.trim().slice(-200) || "powershell falló");
				const found = parsePodaProcesses(result.stdout);
				if (found.length === 0) throw new Error("powershell no devolvió procesos");
				return found;
			}
			const result = await capture("ps", ["-eo", "pid=,comm=,args="]);
			if (!result.ok) throw new Error("ps falló");
			return result.stdout
				.split(/\r?\n/)
				.map((line) => /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line))
				.filter((match): match is RegExpExecArray => match !== null)
				.map((match) => ({ pid: Number(match[1]), name: match[2]!, exePath: match[3]!.split(/\s+/)[0] ?? "", commandLine: match[3]! }));
		},
		run: async (plan) => {
			if (plan.kind === "npm") {
				// npm on Windows is a .cmd: its JavaScript runs under this same Node, without a shell.
				const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
				if (!existsSync(npmCli)) return { ok: false, output: `no encontré npm junto a Node (${npmCli})` };
				const result = await capture(process.execPath, [npmCli, ...plan.args]);
				return { ok: result.ok, output: `${result.stdout}\n${result.stderr}` };
			}
			if (plan.kind === "winget") {
				const result = await capture("winget", plan.args);
				return { ok: result.ok, output: `${result.stdout}\n${result.stderr}` };
			}
			const result = await idupi(["update", plan.flag, "--json"]);
			let ok = result.ok;
			try {
				const steps = parseJsonOutput(result.stdout).steps;
				if (Array.isArray(steps)) ok = ok && steps.every((step) => (step as { status?: unknown }).status !== "failed");
			} catch {
				ok = false;
			}
			return { ok, output: `${result.stdout}\n${result.stderr}` };
		},
		load: () => {
			try {
				const saved = JSON.parse(readFileSync(statePath, "utf8")) as { feed?: unknown; auto?: unknown };
				const feed = saved.feed && typeof saved.feed === "object" ? (saved.feed as PodaUpdateFeed) : null;
				return { feed: feed && Array.isArray(feed.items) && typeof feed.checkedAt === "string" ? { ...feed, items: podaUpdateItems(feed.items) } : null, auto: saved.auto === true };
			} catch {
				return { feed: null, auto: false };
			}
		},
		save: (state) => {
			mkdirSync(root, { recursive: true });
			const temp = `${statePath}.${process.pid}.tmp`;
			writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
			renameSync(temp, statePath);
		},
		log: (entry) => {
			mkdirSync(root, { recursive: true });
			appendFileSync(join(root, "updates-log.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
		},
	};
}
