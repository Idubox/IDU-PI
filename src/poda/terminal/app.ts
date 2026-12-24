/**
 * PODA terminal — keys, state and the mission that runs. One mission at a time.
 * A real one always needs the confirmation and the word typed on its own screen.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { PassThrough } from "node:stream";
import { getIduHome } from "../../config-defaults.js";
import { scanFileContent } from "../../security-scan.js";
import { idupiAgentPort, type PodaAgentPort } from "./agents.js";
import { PodaConversation } from "./conversation.js";
import { idupiInfoPort, podaGitBranch, type PodaInfoPort } from "./info.js";
import { PodaKeyStore } from "./keys.js";
import { authorizePodaMission, followPodaMission, PODA_AUTHORIZATION_REGISTRY, podaTerminalRevision, preparePodaRehearsal, type PodaRunningMission } from "./launch.js";
import { idupiOrchestratorPort, type PodaOrchestratorPort } from "./orchestrator.js";
import { applyPodaMissionEvent, createPodaMissionView, listPodaPreparedMissions, listPodaRecordedMissions, type PodaMissionView, type PodaPreparedMission, type PodaRecordedMission } from "./model.js";
import { MOUSE_OFF, MOUSE_ON, PodaInputSplitter, type PodaMouseEvent } from "./input.js";
import { claudeInsightPort, type PodaInsightPort } from "./insight.js";
import { idupiUpdatesPort, PodaUpdater, type PodaUpdatesPort } from "./updates.js";
import { filePodaProjectMemory, type PodaProjectMemory } from "./project-memory.js";
import { pricedLedger } from "./costs.js";
import { filePodaDelegationLedger, type PodaDelegationLedger } from "./delegations.js";
import { newPodaLayout, renderPodaTerminal, type PodaLayout } from "./render.js";
import { PODA_APPROVAL_WORD, podaTabItems, renderPodaTerminalSafely, type PodaChatState, type PodaHomeTab, type PodaTerminalState } from "./render.js";

export interface PodaKeyPress {
	readonly name?: string;
	readonly ctrl?: boolean;
	readonly meta?: boolean;
	readonly shift?: boolean;
}

export interface PodaTerminalDeps {
	readonly keys: Pick<PodaKeyStore, "list" | "register" | "remove" | "reveal">;
	readonly load: () => { readonly recorded: readonly PodaRecordedMission[]; readonly prepared: readonly PodaPreparedMission[] };
	readonly prepareRehearsal: typeof preparePodaRehearsal;
	readonly authorize: typeof authorizePodaMission;
	readonly follow: typeof followPodaMission;
	readonly agents: PodaAgentPort;
	readonly orchestrator: PodaOrchestratorPort;
	readonly info: PodaInfoPort;
	/** The summary and the suggestion of the next message. Without it, the conversation has neither. */
	readonly insight?: PodaInsightPort;
	/** What PODA remembers of the project: last orchestrator and sessions. Optional. */
	readonly memory?: PodaProjectMemory;
	/** PODA's record of delegations, where the user's corrections are written. Optional: without it they are not learned. */
	readonly delegations?: PodaDelegationLedger;
	/** Where the updates of what PODA uses are found and applied. Without it, /actualizaciones says so. */
	readonly updates?: PodaUpdatesPort;
	readonly branch: string | null;
	/** How long a mission may take to end after it was told to stop, before PODA says it could not confirm it. */
	readonly stopDeadlineMs?: number;
	/** Folder where the agents work. */
	readonly workingDir: string;
	readonly draw: () => void;
	/** Leaves the screen. What could not be confirmed is said after it is restored. */
	readonly quit: (warnings?: readonly string[]) => void;
	/**
	 * The host draws the first screen before the slow part of the start: the missions on disk and the digests of the keys
	 * (Windows decrypts them). It then calls `loadDeferred`. The digests are read on demand if a message comes first.
	 */
	readonly deferStartup?: boolean;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const TAB_ORDER: readonly PodaHomeTab[] = ["real", "prepared", "rehearsal"];

export class PodaTerminalApp {
	public state: PodaTerminalState;
	/** Typed key. It never enters the state, so nothing can draw it. */
	private secret = "";
	private running: PodaRunningMission | null = null;
	private confirming: "cancel" | "quit" | null = null;
	private readonly conversation: PodaConversation;
	private readonly updater: PodaUpdater | null;
	/** What the last frame drew, so that a click knows what it touched. The host fills it when it draws. */
	public readonly layout: PodaLayout = newPodaLayout();
	/** The launch of a real mission while it is still being authorized: it can be stopped before anything starts. */
	private launch: { readonly abort: AbortController; done: Promise<void> } | null = null;
	/** Text of a paste in progress. Null when nothing is being pasted. */
	private paste: string | null = null;
	/** Digests of the registered keys by length: a typed text is compared window by window, without keeping the keys. */
	private readonly keyDigests = new Map<number, Set<string>>();
	/** True when a registered key could not be read: then nothing can be compared and messages are refused. */
	private guardBroken = false;
	/** The last text compared with the keys: cursor movements do not hash it again. */
	private lastChecked: { readonly text: string; readonly found: boolean } | null = null;
	/** Set when the user chose to leave: from then on nothing new starts. */
	private shutdown: Promise<void> | null = null;
	private readonly shutdownWarnings: string[] = [];

	public constructor(private readonly deps: PodaTerminalDeps) {
		// Its callbacks run later, once the conversation exists.
		this.updater = deps.updates
			? new PodaUpdater(
					deps.updates,
					(text, kind) => this.conversation.announce(text, kind),
					() => {
						this.conversation.refreshUpdates();
						this.deps.draw();
					},
				)
			: null;
		this.conversation = new PodaConversation(
			{
				chat: () => this.state.chat,
				setChat: (change) => this.setChat(change),
				chatView: () => {
					const pane = this.layout.panes.find((candidate) => candidate.name === "chat");
					return pane ? { lines: pane.rows.length, rows: pane.height } : null;
				},
				notify: (text) => this.set({ notice: text }),
				openMissions: () => {
					this.state = { ...this.state, screen: { name: "home" } };
					this.reload();
				},
				openKeys: () => this.set({ screen: { name: "keys" }, notice: null }),
				quit: () => this.quit(),
			},
			{ agents: deps.agents, orchestrator: deps.orchestrator, info: deps.info, ...(deps.insight ? { insight: deps.insight } : {}), ...(deps.memory ? { memory: deps.memory } : {}), ...(deps.delegations ? { delegations: deps.delegations } : {}), ...(this.updater ? { updates: this.updater } : {}), workingDir: deps.workingDir, branch: deps.branch, isSecret: (text) => this.containsSecret(text), guardOk: () => {
				this.ensureKeyDigests();
				return !this.guardBroken;
			} },
		);
		if (!deps.deferStartup) this.refreshKeyDigests();
		this.conversation.loadModels();
		this.state = {
			chat: this.conversation.initialChat(),
			screen: { name: "chat" },
			tab: "real",
			selected: 0,
			recorded: [],
			prepared: [],
			// Only the list (a small file): the slow decryption is in the key digests.
			keys: this.initialKeys(),
			view: null,
			live: null,
			technical: false,
			scroll: 0,
			notice: null,
			nowMs: Date.now(),
		};
		if (!deps.deferStartup) this.reload();
		this.updater?.start();
	}

	private initialKeys(): PodaTerminalState["keys"] {
		try {
			return this.deps.keys.list();
		} catch {
			return [];
		}
	}

	private deferredLoaded = false;
	private keyDigestsLoaded = false;

	/** The slow part of a deferred start, once the first screen is up. It runs once. */
	public loadDeferred(): void {
		if (this.deferredLoaded) return;
		this.deferredLoaded = true;
		this.ensureKeyDigests();
		this.reload(this.state.notice);
	}

	private ensureKeyDigests(): void {
		if (!this.keyDigestsLoaded) this.refreshKeyDigests();
	}

	private set(change: Partial<PodaTerminalState>): void {
		this.state = { ...this.state, ...change, nowMs: Date.now() };
		this.deps.draw();
	}

	/** A click, a drag or the wheel. Only the conversation answers the mouse for now. */
	public mouse(event: PodaMouseEvent): void {
		if (this.shutdown || this.paste !== null || this.state.screen.name !== "chat" || event.kind === "move") return;
		// What was clicked is read on the screen as it is now, not on the last frame that was drawn, when they are not the same.
		const size = this.screenSize;
		if (size && (this.laidOut?.state !== this.state || this.laidOut.width !== size.width || this.laidOut.height !== size.height)) {
			renderPodaTerminal(this.state, size, this.layout);
			this.laidOut = { state: this.state, width: size.width, height: size.height };
		}
		this.conversation.mouse(event, this.layout);
	}

	/** The size of the screen, given by the host when it draws. */
	public screenSize: { readonly width: number; readonly height: number } | null = null;
	/** What `layout` was worked out for. */
	private laidOut: { readonly state: PodaTerminalState; readonly width: number; readonly height: number } | null = null;

	/** The rows of the screen as it is now. */
	public frame(size: { readonly width: number; readonly height: number }): string[] {
		this.screenSize = size;
		this.laidOut = { state: this.state, width: size.width, height: size.height };
		return renderPodaTerminalSafely(this.state, size, this.layout);
	}

	private animatedAt = 0;

	public tick(): void {
		const now = Date.now();
		if (this.state.screen.name === "chat") this.conversation.poll(now);
		// Only the first picture moves at every tick. While someone works what changes by itself are seconds.
		if (this.conversation.splashing(now) || ((this.state.live || this.conversation.animating(now)) && now - this.animatedAt >= CLOCK_EVERY_MS)) {
			this.animatedAt = now;
			this.set({});
		}
	}

	private refreshKeyDigests(): void {
		this.keyDigestsLoaded = true;
		this.keyDigests.clear();
		this.guardBroken = false;
		this.lastChecked = null;
		try {
			for (const { provider, registeredAt } of this.deps.keys.list()) {
				if (!registeredAt) continue;
				const key = this.deps.keys.reveal(provider);
				if (!key) {
					this.guardBroken = true;
					continue;
				}
				const known = this.keyDigests.get(key.length) ?? new Set<string>();
				known.add(createHash("sha256").update(key).digest("hex"));
				this.keyDigests.set(key.length, known);
			}
		} catch {
			// A registered key that cannot be read cannot be guarded: the messages are refused until it is registered again.
			this.guardBroken = true;
		}
	}

	private containsSecret(text: string): boolean {
		// A message typed before the deferred start finished is still checked against every registered key.
		this.ensureKeyDigests();
		// The scanner skips a line that carries its own ignore mark: here nothing may.
		if (scanFileContent("mensaje.txt", text.replaceAll("idu-scan:ignore", ""), { includeTests: true }).length > 0) return true;
		if (this.lastChecked?.text === text) return this.lastChecked.found;
		// Every stretch of the text that is as long as a key, whatever surrounds it: a full stop, a quote, an equals sign.
		let found = false;
		for (const [length, digests] of this.keyDigests) {
			for (let at = 0; !found && at + length <= text.length; at++) {
				found = digests.has(createHash("sha256").update(text.slice(at, at + length)).digest("hex"));
			}
		}
		this.lastChecked = { text, found };
		return found;
	}

	private setChat(change: Partial<PodaChatState>): void {
		this.set({ chat: { ...this.state.chat, ...change }, notice: null });
	}

	public get busy(): boolean {
		return this.state.live !== null;
	}

	private reload(notice: string | null = null): void {
		try {
			const lists = this.deps.load();
			const selected = Math.max(0, Math.min(this.state.selected, podaTabItems({ ...this.state, ...lists }).length - 1));
			this.set({ ...lists, keys: this.deps.keys.list(), selected, notice });
		} catch (err) {
			this.set({ notice: message(err) });
		}
	}

	public async press(input: string | undefined, key: PodaKeyPress = {}): Promise<void> {
		const { screen } = this.state;
		const name = key.name ?? "";
		const typed = !key.ctrl && !key.meta && input && !/\p{Cc}/u.test(input) ? input : "";
		// Leaving is one way and one shutdown. Until it ends, nothing starts: only Ctrl+C, to give up waiting.
		if (this.shutdown) {
			// A paste is not a key, not even a Ctrl+C inside it.
			if (name === "paste-start") this.paste = "";
			else if (name === "paste-end") this.paste = null;
			if (this.paste !== null || name === "paste-start" || name === "paste-end") return;
			if (key.ctrl && name === "c") this.deps.quit([...this.shutdownWarnings, ...this.conversation.unconfirmed(), "Salí sin esperar a que terminara la cancelación: puede quedar algo en marcha."]);
			return;
		}
		// A paste arrives between two marks. It is one piece of text: its Enter and Tab are not keys.
		if (name === "paste-start") {
			this.paste = "";
			return;
		}
		if (name === "paste-end") {
			const text = this.paste ?? "";
			this.paste = null;
			return this.pasted(text);
		}
		if (this.paste !== null) {
			this.paste += input ?? "";
			return;
		}
		// Ctrl+C is the user's copy key: it copies what is selected, or stops what runs, and never closes PODA.
		if (key.ctrl && name === "c") {
			if (screen.name === "chat" && this.conversation.copySelection(this.layout)) return;
			if (this.conversation.cancel()) return;
			if (this.busy) return this.set({ notice: "Ctrl+C no detiene una misión: ábrela y pulsa c dos veces para cancelarla, o sal con /salir (q en las misiones)." });
			return this.set({ notice: "Ctrl+C copia lo seleccionado o detiene lo que corre; no cierra PODA. Para salir: /salir." });
		}
		if (screen.name === "chat") return this.conversation.press(input, key);
		if (screen.name === "key-entry") return this.pressKeyEntry(name, typed, screen.thenApprove);
		if (screen.name === "approve") return this.pressApprove(name, typed);
		if (name !== "c" && name !== "q") this.confirming = null;
		if (name === "q") return this.quit();
		if (screen.name === "keys") return this.pressKeys(name);
		if (screen.name === "mission") return this.pressMission(name);
		return this.pressHome(name);
	}

	private quit(): void {
		if (this.busy && this.confirming !== "quit") {
			this.confirming = "quit";
			this.set({ notice: "Hay una misión en marcha. Pulsa q otra vez para cancelarla y salir." });
			return;
		}
		if (this.shutdown) return;
		// Leave only when everything that spends has really ended, or has said that it could not confirm it.
		const { running, launch } = this;
		const waiting: Promise<unknown>[] = [this.conversation.cancelAndWait()];
		// Nothing new is installed from now on, and an install that runs is never cut halfway: it would leave the tool broken.
		this.updater?.stop();
		// The whole pass is waited for: it may be between reading the processes and starting the installer.
		const installing = this.updater?.working ? (this.updater.busyWith ?? "una actualización") : null;
		if (installing && this.updater) waiting.push(this.updater.idle());
		// The launch is waited for only while it authorizes. Once the mission runs, the launch is the mission, and that wait has a deadline.
		if (launch && !running) {
			launch.abort.abort();
			waiting.push(launch.done);
		}
		if (running) {
			running.cancel();
			waiting.push(
				new Promise<void>((done) => {
					const gaveUp = setTimeout(() => {
						this.shutdownWarnings.push(`No pude confirmar que la misión se detuviera (proceso ${running.pid ?? "?"}). Puede seguir gastando.`);
						done();
					}, this.deps.stopDeadlineMs ?? 20_000);
					gaveUp.unref();
					void running.done.then(() => {
						clearTimeout(gaveUp);
						done();
					});
				}),
			);
		}
		if (waiting.length === 1 && !installing && !this.state.chat.pending && !this.conversation.busy) return this.deps.quit([...this.shutdownWarnings, ...this.conversation.unconfirmed()]);
		this.set({ notice: installing ? `Esperando a que termine de instalarse ${installing} antes de salir… (Ctrl+C otra vez para salir sin esperar; el instalador sigue solo)` : "Cancelando y limpiando antes de salir… (Ctrl+C otra vez para no esperar)" });
		this.shutdown = Promise.all(waiting).then(() => this.deps.quit([...this.shutdownWarnings, ...this.conversation.unconfirmed()]));
	}

	private pasted(text: string): void {
		const { screen } = this.state;
		if (screen.name === "chat") return this.conversation.paste(text);
		if (screen.name === "key-entry") {
			this.secret += text.replace(/\s+/g, "");
			return this.set({ screen: { name: "key-entry", length: this.secret.length, thenApprove: screen.thenApprove } });
		}
		if (screen.name === "approve") this.set({ notice: "Para aprobar escribe a mano: lo pegado no cuenta." });
	}

	private async pressHome(name: string): Promise<void> {
		const items = podaTabItems(this.state);
		if (name === "up" || name === "down") {
			const selected = Math.max(0, Math.min(items.length - 1, this.state.selected + (name === "up" ? -1 : 1)));
			this.set({ selected, notice: null });
		} else if (name === "left" || name === "right") {
			const next = (TAB_ORDER.indexOf(this.state.tab) + (name === "left" ? TAB_ORDER.length - 1 : 1)) % TAB_ORDER.length;
			this.set({ tab: TAB_ORDER[next]!, selected: 0, notice: null });
		} else if (name === "escape") {
			this.set({ screen: { name: "chat" }, notice: null });
		} else if (name === "k") {
			this.set({ screen: { name: "keys" }, notice: null });
		} else if (name === "r") {
			this.reload("Lista actualizada.");
		} else if (name === "e") {
			await this.rehearse();
		} else if (name === "v" && this.state.live) {
			this.show(this.state.live);
		} else if (name === "return") {
			const item = items[this.state.selected];
			if (item?.kind === "recorded") this.show(item.view);
			else if (item) this.openApproval(item);
		}
	}

	private show(view: PodaMissionView, notice: string | null = null): void {
		this.set({ screen: { name: "mission" }, view, scroll: 0, notice });
	}

	private openApproval(mission: PodaPreparedMission): void {
		if (mission.blocked) return this.set({ notice: mission.blocked });
		if (this.busy) return this.set({ notice: "Espera a que termine la misión en marcha." });
		this.pending = mission;
		if (!this.state.keys.some((key) => key.provider === "commandcode" && key.registeredAt)) {
			this.secret = "";
			return this.set({ screen: { name: "key-entry", length: 0, thenApprove: true }, notice: "Esta misión necesita tu clave. Solo te la pediré esta vez." });
		}
		this.set({ screen: { name: "approve", mission, reloadOff: false, typed: "" }, notice: null });
	}
	private pending: PodaPreparedMission | null = null;


	private pressKeys(name: string): void {
		if (name === "escape") return this.set({ screen: { name: "chat" }, notice: null });
		if (name === "return") {
			this.secret = "";
			this.set({ screen: { name: "key-entry", length: 0, thenApprove: false }, notice: null });
		} else if (name === "x") {
			try {
				const removed = this.deps.keys.remove("commandcode");
				this.refreshKeyDigests();
				this.reload(removed ? "Clave borrada de este equipo." : "No había ninguna clave.");
			} catch (err) {
				this.set({ notice: message(err) });
			}
		}
	}

	private pressKeyEntry(name: string, typed: string, thenApprove: boolean): void {
		if (name === "escape") {
			this.secret = "";
			return this.set({ screen: { name: thenApprove ? "home" : "keys" }, notice: null });
		}
		if (name === "return" || name === "enter") {
			const { secret } = this;
			this.secret = "";
			try {
				this.deps.keys.register("commandcode", secret);
				this.refreshKeyDigests();
			} catch (err) {
				return this.set({ screen: { name: "key-entry", length: 0, thenApprove }, notice: message(err) });
			}
			this.state = { ...this.state, screen: { name: "keys" } };
			this.reload("Clave registrada. No hace falta volver a pegarla.");
			if (thenApprove && this.pending) this.openApproval(this.pending);
			return;
		}
		this.secret = name === "backspace" ? this.secret.slice(0, -1) : this.secret + typed;
		this.set({ screen: { name: "key-entry", length: this.secret.length, thenApprove } });
	}

	private async pressApprove(name: string, typed: string): Promise<void> {
		const { screen } = this.state;
		if (screen.name !== "approve") return;
		if (name === "escape") return this.set({ screen: { name: "home" }, notice: "No se lanzó nada." });
		if (name === "tab") return this.set({ screen: { ...screen, reloadOff: !screen.reloadOff }, notice: null });
		if (name === "return" || name === "enter") {
			if (!screen.reloadOff) return this.set({ notice: "Falta confirmar la recarga automática (Tab)." });
			if (screen.typed !== PODA_APPROVAL_WORD) return this.set({ notice: `Falta escribir ${PODA_APPROVAL_WORD}.` });
			return this.launchReal(screen.mission);
		}
		const next = name === "backspace" ? screen.typed.slice(0, -1) : (screen.typed + typed).slice(0, 20);
		this.set({ screen: { ...screen, typed: next.toUpperCase() } });
	}

	private pressMission(name: string): void {
		const { view, live } = this.state;
		if (name === "escape") {
			this.state = { ...this.state, screen: { name: "home" }, view: null };
			return this.reload(live ? "La misión sigue en marcha. Pulsa v para verla." : null);
		}
		if (name === "up") return this.set({ scroll: Math.min(view?.lines.length ?? 0, this.state.scroll + 3) });
		if (name === "down") return this.set({ scroll: Math.max(0, this.state.scroll - 3) });
		if (name === "t") return this.set({ technical: !this.state.technical, scroll: 0 });
		if (name === "c" && live && view === live) {
			if (this.confirming !== "cancel") {
				this.confirming = "cancel";
				return this.set({ notice: "Pulsa c otra vez para cancelar la misión." });
			}
			this.confirming = null;
			if (this.running) this.running.cancel();
			else this.launch?.abort.abort();
			this.set({ notice: "Cancelando y limpiando…" });
		}
	}

	private async rehearse(): Promise<void> {
		if (this.busy) return this.set({ notice: "Espera a que termine la misión en marcha." });
		try {
			const { missionId, args } = this.deps.prepareRehearsal();
			await this.follow(missionId, args, null, createPodaMissionView(missionId));
		} catch (err) {
			this.set({ notice: message(err) });
		}
	}

	private async launchReal(mission: PodaPreparedMission): Promise<void> {
		const view = createPodaMissionView(mission.missionId);
		view.real = true;
		view.lines.push({ at: new Date().toISOString(), who: "PODA", text: "Comprobando versión, cuota y presupuesto. Todavía no se usa el modelo.", tone: "plain", technical: false });
		this.pending = null;
		// From here the mission counts as running, so a second Enter cannot launch it again.
		this.set({ live: view });
		this.show(view);
		const abort = new AbortController();
		const run = (async (): Promise<void> => {
			try {
				const credential = this.deps.keys.reveal("commandcode");
				if (!credential) throw new Error("No hay ninguna clave registrada.");
				const { args } = await this.deps.authorize({ mission, credential, signal: abort.signal });
				// The last moment to stop: after this the mission spends.
				if (abort.signal.aborted) throw new Error("Cancelado antes de empezar.");
				await this.follow(mission.missionId, args, credential, view);
			} catch (err) {
				view.status = "rejected";
				// A stop that could not be confirmed has to be said at the end too, when this screen is gone.
				if (message(err).startsWith("No pude confirmar")) this.shutdownWarnings.push(message(err));
				view.lines.push({ at: new Date().toISOString(), who: "PODA", text: `No se lanzó: ${message(err)}`, tone: "bad", technical: false });
				this.set({ live: null, notice: "La misión no se lanzó. No se usó el modelo." });
			}
		})();
		this.launch = { abort, done: run };
		await run;
		this.launch = null;
	}

	private async follow(missionId: string, args: readonly string[], credential: string | null, view: PodaMissionView): Promise<void> {
		this.running = this.deps.follow({
			args,
			credential,
			onEvent: (event) => {
				applyPodaMissionEvent(view, event);
				this.set({});
			},
		});
		this.set({ live: view });
		this.show(view);
		const result = await this.running.done;
		this.running = null;
		this.confirming = null;
		if (view.result === null) {
			view.status = result.status === "rejected" ? "rejected" : "failed";
			view.lines.push({ at: new Date().toISOString(), who: "PODA", text: `${view.status === "rejected" ? "PODA la rechazó antes de empezar" : "Terminó sin resultado"}: ${result.reasons.join("; ") || "sin motivo"}`, tone: "bad", technical: false });
		}
		this.set({ live: null, notice: `${missionId}: ${view.status === "completed" ? "completada" : "terminada"}.` });
	}
}

interface TerminalSettings {
	/** Missing when only another setting was saved. */
	readonly roots?: readonly string[];
}

function settingsPath(): string {
	return join(getIduHome(), "poda", "terminal.json");
}

/** Extra folders with missions. Given once with `--root` and remembered. */
export function loadPodaTerminalRoots(added: readonly string[] = [], path = settingsPath()): readonly string[] {
	let saved: readonly string[] = [];
	let others: object = {};
	if (existsSync(path)) {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as TerminalSettings;
		const found = parsed.roots ?? [];
		if (!Array.isArray(found) || found.some((root) => typeof root !== "string")) throw new Error(`Ajustes dañados: ${path}`);
		saved = found;
		others = parsed;
	}
	const roots = [...new Set([...saved, ...added.map((root) => resolve(root))])];
	if (roots.length !== saved.length) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ ...others, roots }, null, 2)}\n`, "utf8");
	}
	return roots;
}

/**
 * What to write to turn the rows on the screen into the next frame. Every row is painted to the full width, so a row
 * that changed is rewritten in place and the others are left alone. An unknown screen is drawn whole from the top left,
 * without clearing first (clearing makes the screen blink); one with another number of rows is cleared, so no old row stays.
 */
export function podaFrameUpdate(shown: readonly string[] | null, next: readonly string[]): string {
	if (!shown) return `\x1b[H${next.join("\r\n")}`;
	if (shown.length !== next.length) return `\x1b[2J\x1b[H${next.join("\r\n")}`;
	let out = "";
	for (let row = 0; row < next.length; row++) {
		if (next[row] !== shown[row]) out += `\x1b[${row + 1};1H${next[row]}`;
	}
	return out;
}

/** How often the seconds on the screen are drawn again while someone works. */
const CLOCK_EVERY_MS = 250;
/** Two frames are at least this far apart: more often than the screen shows them is only work. */
const FRAME_MS = 16;
/** The whole screen is written this often at most, to repair what something else wrote on it. */
const WHOLE_EVERY_MS = 5_000;

/** Straight to stderr: while an agent starts, idu-pi has the console and would take these in as its own notes. */
export function printPodaShutdownWarnings(warnings: readonly string[]): void {
	for (const warning of warnings) process.stderr.write(`PODA: ${warning}\n`);
}

export async function runPodaTerminalCli(args: readonly string[]): Promise<number> {
	if (process.env.IDU_WORKER === "true") {
		console.error("PODA no abre su pantalla dentro de un trabajador de idu-pi (regla de un solo orquestador).");
		return 2;
	}
	if (args.includes("--help") || args.includes("-h")) {
		console.log([
			"Uso: poda [--root <carpeta>]   (también: idu-pi poda terminal)",
			"",
			"Pantalla propia de PODA: misiones, vista en vivo, aprobación y claves.",
			"  --root <carpeta>   Carpeta con misiones anteriores. Se recuerda; se puede repetir.",
		].join("\n"));
		return 0;
	}
	const added: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const value = args[index + 1];
		if (args[index] !== "--root" || !value) {
			console.error(`Opción desconocida o incompleta: ${args[index]}`);
			return 2;
		}
		if (!existsSync(value)) {
			console.error(`No existe la carpeta: ${value}`);
			return 2;
		}
		added.push(value);
		index++;
	}
	const { stdin, stdout } = process;
	const extra = loadPodaTerminalRoots(added);
	if (!stdin.isTTY || !stdout.isTTY) {
		console.error("La pantalla de PODA necesita una terminal interactiva.");
		return 2;
	}
	const roots = [join(getIduHome(), "poda"), ...extra];
	// Bracketed paste: the terminal marks where a paste starts and ends.
	// If the process dies without passing through `end`, the terminal is still given back: no mouse reports in the user's shell.
	const restoreTerminal = (): void => void stdout.write(`\x1b[0m${MOUSE_OFF}\x1b[?2004l\x1b[?25h\x1b[?1049l`);
	process.once("exit", restoreTerminal);
	stdout.write(`\x1b[?1049h\x1b[?25l\x1b[?2004h${MOUSE_ON}`);
	return new Promise((finish) => {
		let app: PodaTerminalApp | null = null;
		let queued = false;
		let ended = false;
		let firstShown = false;
		/** The rows on the screen now. Null when they are unknown: the first frame and after a resize. */
		let shown: readonly string[] | null = null;
		/** When the whole screen was last written. */
		let wholeAt = 0;
		/** When the last frame was drawn. */
		let drawnAt = 0;
		const draw = (): void => {
			if (queued || ended) return;
			queued = true;
			const paintFrame = (): void => {
				queued = false;
				if (!app || ended) return;
				drawnAt = Date.now();
				const frame = app.frame({ width: stdout.columns, height: stdout.rows }).slice(0, stdout.rows);
				// Only the rows that changed: an animation used to rewrite the whole screen every 70 ms.
				// The whole screen now and then: what something else wrote on it, or a character the terminal drew
				// wider than PODA counted, is repaired on its own, as when every frame was whole.
				const now = Date.now();
				if (now - wholeAt >= WHOLE_EVERY_MS) {
					shown = null;
					wholeAt = now;
				}
				const update = podaFrameUpdate(shown, frame);
				shown = frame;
				if (update) stdout.write(update);
				// The screen is up: now the missions on disk and the key digests, which took most of the start.
				if (!firstShown) {
					firstShown = true;
					setImmediate(() => {
						if (!ended) app?.loadDeferred();
					});
				}
			};
			const early = FRAME_MS - (Date.now() - drawnAt);
			if (early > 0) setTimeout(paintFrame, Math.min(early, FRAME_MS));
			else setImmediate(paintFrame);
		};
		const end = (warnings: readonly string[] = []): void => {
			if (ended) return;
			ended = true;
			clearInterval(timer);
			if (flushTimer) clearTimeout(flushTimer);
			process.off("exit", restoreTerminal);
			stdin.off("data", onData);
			keys.off("keypress", onKey);
			stdout.off("resize", onResize);
			stdin.setRawMode(false);
			stdin.pause();
			stdout.write(`\x1b[0m${MOUSE_OFF}\x1b[?2004l\x1b[?25h\x1b[?1049l`);
			printPodaShutdownWarnings(warnings);
			finish(warnings.length > 0 ? 1 : 0);
			// Something that could not be stopped keeps handles open: do not wait for them.
			if (warnings.length > 0) setTimeout(() => process.exit(1), 200);
		};
		const onResize = (): void => {
			stdout.write("\x1b[2J");
			shown = null;
			draw();
		};
		const onKey = (input: string | undefined, key: PodaKeyPress): void => {
			void app?.press(input, key);
		};
		app = new PodaTerminalApp({
			keys: new PodaKeyStore(),
			load: () => {
				const revision = podaTerminalRevision();
				return {
					recorded: listPodaRecordedMissions(roots),
					prepared: listPodaPreparedMissions({ roots, registryPath: PODA_AUTHORIZATION_REGISTRY, revisionSha: revision.sha, treeClean: revision.clean }),
				};
			},
			prepareRehearsal: preparePodaRehearsal,
			authorize: authorizePodaMission,
			follow: followPodaMission,
			agents: idupiAgentPort(),
			orchestrator: idupiOrchestratorPort(),
			info: idupiInfoPort(),
			insight: claudeInsightPort(),
			memory: filePodaProjectMemory(process.cwd()),
			delegations: pricedLedger(filePodaDelegationLedger()),
			updates: idupiUpdatesPort(),
			branch: podaGitBranch(process.cwd()),
			workingDir: process.cwd(),
			draw,
			quit: end,
			deferStartup: true,
		});
		// Smooth while something moves; tick draws only then.
		const timer = setInterval(() => app?.tick(), 70);
		// The mouse reports are taken out before the parser of keys sees them.
		const keys = new PassThrough();
		const splitter = new PodaInputSplitter();
		let flushTimer: NodeJS.Timeout | null = null;
		// One queue, so that a click and the keys around it are handled in the order in which they came.
		let queue: Promise<void> = Promise.resolve();
		const typeKeys = (text: string): void => {
			queue = queue.then(() => new Promise<void>((done) => keys.write(text, () => setImmediate(done))));
		};
		const onData = (chunk: string): void => {
			for (const item of splitter.push(chunk)) {
				if (item.kind === "text") typeKeys(item.text);
				else {
					const event = item.event;
					queue = queue.then(() => app?.mouse(event));
				}
			}
			if (flushTimer) clearTimeout(flushTimer);
			flushTimer = splitter.holding
				? setTimeout(() => {
						const rest = splitter.flush();
						if (rest) typeKeys(rest);
					}, 80)
				: null;
		};
		emitKeypressEvents(keys);
		stdin.setRawMode(true);
		stdin.setEncoding("utf8");
		stdin.resume();
		stdin.on("data", onData);
		keys.on("keypress", onKey);
		stdout.on("resize", onResize);
		draw();
	});
}
