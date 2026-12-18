/**
 * PODA terminal — the conversation: the orchestrator of the session, the agents
 * of the fleet, the `/` and `@` menus and the lists to choose from.
 *
 * The text goes to the orchestrator, or to the specialist chosen with `@`,
 * exactly as it was typed.
 */
import { type PodaAgentCall, type PodaAgentInfo, type PodaAgentPort, resolvePodaAgent } from "./agents.js";
import { EMPTY_PODA_EDITOR, editPodaInput, parsePodaChatInput, podaTypedText } from "./chat.js";
import type { PodaInfoPort } from "./info.js";
import { PODA_DEFAULT_ORCHESTRATOR, type PodaOrchestratorCall, type PodaOrchestratorPort, podaEffortsFor, podaModelsFor } from "./orchestrator.js";
import type { PodaChatEntry, PodaChatState, PodaMenu, PodaPicker, PodaPickerItem } from "./render.js";

export interface PodaConversationKey {
	readonly name?: string;
	readonly ctrl?: boolean;
	readonly meta?: boolean;
	readonly shift?: boolean;
}

export interface PodaConversationHost {
	chat(): PodaChatState;
	setChat(change: Partial<PodaChatState>): void;
	/** Shows a short line under the screen. */
	notify(text: string): void;
	openMissions(): void;
	openKeys(): void;
	quit(): void;
}

export interface PodaConversationDeps {
	readonly agents: PodaAgentPort;
	readonly orchestrator: PodaOrchestratorPort;
	readonly info: PodaInfoPort;
	readonly workingDir: string;
	readonly branch: string | null;
	/** True when the text holds a key that was registered, or one that looks like a secret. */
	readonly isSecret: (text: string) => boolean;
	/** False when a registered key could not be read, so nothing can be compared with it. */
	readonly guardOk: () => boolean;
}

export const PODA_COMMANDS: readonly (readonly [string, string])[] = [
	["/terminal", "Cambiar CLI del orquestador"],
	["/modelo", "Elegir modelo"],
	["/esfuerzo", "Ajustar esfuerzo"],
	["/agentes", "Explorar la flota y elegir un agente"],
	["/principal", "Volver a hablar con el orquestador"],
	["/capsula", "Ver la sesión limpia"],
	["/nueva", "Abrir una sesión limpia"],
	["/limpia", "Cápsula limpia de los especialistas"],
	["/estado", "CLIs y flota de idu-pi"],
	["/cuota", "Cuota por CLI (sin lectura reciente gasta una llamada pequeña)"],
	["/sesiones", "Sesiones de idu-pi de todas tus carpetas"],
	["/misiones", "Misiones de PODA: historial y ensayo"],
	["/claves", "Registrar la clave de Command Code"],
	["/ayuda", "Atajos y comandos"],
	["/salir", "Cerrar PODA"],
];

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** The most that can be typed or pasted. Everything below is compared with the registered keys in full. */
const MAX_INPUT_CHARS = 200_000;
const now = (): string => new Date().toISOString();
const bare = (model: string): string => model.replace(/^[^/]+\//, "");

export class PodaConversation {
	/** Session of each specialist, so that it remembers the conversation. */
	private readonly sessions = new Map<string, string>();
	private orchestratorSession: string | null = null;
	private call: { cancel(): void } | null = null;
	private callDone: Promise<unknown> | null = null;
	/** Stops that could not be confirmed: the screen may be gone when they are known, so they are kept to be said at the end. */
	private readonly unconfirmedStops: string[] = [];
	/** Changes when the conversation starts again, so that an answer that was still coming cannot bring the old one back. */
	private generation = 0;
	private readonly history: string[] = [];
	private historyAt: number | null = null;
	/** The text for which the user closed the menu. */
	private dismissed: string | null = null;

	public constructor(
		private readonly host: PodaConversationHost,
		private readonly deps: PodaConversationDeps,
	) {}

	public initialChat(): PodaChatState {
		const entries: PodaChatEntry[] = [];
		let agents: readonly PodaAgentInfo[] = [];
		let clis: PodaChatState["clis"] = [];
		try {
			agents = this.deps.agents.list(this.deps.workingDir);
		} catch (err) {
			entries.push({ kind: "error", who: "PODA", at: now(), text: `No pude leer tu flota de agentes: ${message(err)}` });
		}
		try {
			clis = this.deps.orchestrator.clis();
		} catch (err) {
			entries.push({ kind: "error", who: "PODA", at: now(), text: `No pude ver las CLIs instaladas: ${message(err)}` });
		}
		const o = PODA_DEFAULT_ORCHESTRATOR;
		entries.unshift({ kind: "system", who: "PODA", at: now(), text: `Orquestador ${o.cli} · ${o.model} · esfuerzo ${o.effort}. Sesión limpia con una sola herramienta: idu_do. Escribe tu tarea; @ dirige un mensaje a un agente de la flota; / muestra los comandos.` });
		return { entries, editor: EMPTY_PODA_EDITOR, agent: null, agents, clean: true, orchestrator: o, secretInput: false, clis, picker: null, menu: null, context: null, workspace: { dir: this.deps.workingDir, branch: this.deps.branch }, pending: null, scroll: 0 };
	}

	/** True when something was running and now it was told to stop. */
	public cancel(): boolean {
		if (!this.call) return false;
		this.call.cancel();
		return true;
	}

	public unconfirmed(): readonly string[] {
		return this.unconfirmedStops;
	}

	/** Stops what runs and waits until it really ended, or until it says it could not confirm it. */
	public async cancelAndWait(): Promise<void> {
		if (!this.cancel()) return;
		await this.callDone?.catch(() => undefined);
	}

	private get chat(): PodaChatState {
		return this.host.chat();
	}

	private say(kind: PodaChatEntry["kind"], text: string, who = "PODA"): void {
		this.host.setChat({ entries: [...this.chat.entries, { kind, who, text, at: now() }], scroll: 0 });
	}

	// ── keys ────────────────────────────────────────────────────────────────

	public press(input: string | undefined, key: PodaConversationKey): void {
		const name = key.name ?? "";
		if (key.meta && name === "t") return this.openPicker("cli");
		if (key.meta && name === "m") return this.openPicker("model");
		if (key.shift && name === "tab") return this.cycleEffort();
		if (this.chat.picker) return this.pressPicker(input, key);
		if (this.chat.menu && ["up", "down", "tab", "return", "enter", "escape"].includes(name) && !key.shift) return this.pressMenu(name);
		if (name === "pageup") return this.host.setChat({ scroll: this.chat.scroll + 8 });
		if (name === "pagedown") return this.host.setChat({ scroll: Math.max(0, this.chat.scroll - 8) });
		if (name === "return" || name === "enter") return this.submit();
		if (name === "escape") {
			this.historyAt = null;
			return this.edit(EMPTY_PODA_EDITOR);
		}
		if (name === "up" || name === "down") return this.browseHistory(name === "up" ? -1 : 1);
		if (name === "tab") return;
		this.historyAt = null;
		this.edit(editPodaInput(this.chat.editor, key, podaTypedText(input, key)));
	}

	/** Pasted text arrives whole: its line breaks are spaces and it never sends the message. */
	public paste(text: string): void {
		if (this.chat.picker) return this.pressPicker(text, {});
		this.historyAt = null;
		this.edit(editPodaInput(this.chat.editor, {}, podaTypedText(text, {})));
	}

	private edit(editor: PodaChatState["editor"]): void {
		if (editor.text.length > MAX_INPUT_CHARS) return this.host.notify(`Demasiado largo: el máximo son ${MAX_INPUT_CHARS.toLocaleString("es")} caracteres. Pásalo en un archivo.`);
		// Closing the menu holds for that text only.
		if (this.dismissed !== editor.text) this.dismissed = null;
		// A key is hidden as soon as it is typed or pasted, in a message or in a command.
		const secretInput = editor.text.length > 0 && this.deps.isSecret(editor.text);
		this.host.setChat({ editor, menu: this.menuFor(editor.text), secretInput });
	}

	private menuFor(text: string): PodaMenu | null {
		if (!/^[@/]\S*$/.test(text) || this.dismissed === text) return null;
		const typed = text.toLowerCase();
		const items = text.startsWith("/")
			? PODA_COMMANDS.filter(([command]) => command.startsWith(typed)).map(([value, detail]) => ({ value, detail }))
			: this.chat.agents.filter((agent) => `@${agent.slot}`.toLowerCase().startsWith(typed)).map((agent) => ({ value: `@${agent.slot}`, detail: `${agent.harness} · ${agent.role} · ${agent.model}` }));
		return items.length > 0 ? { items, index: 0 } : null;
	}

	private pressMenu(name: string): void {
		const menu = this.chat.menu!;
		if (name === "escape") {
			this.dismissed = this.chat.editor.text;
			return this.host.setChat({ menu: null });
		}
		if (name === "up" || name === "down") return this.host.setChat({ menu: { ...menu, index: (menu.index + (name === "up" ? -1 : 1) + menu.items.length) % menu.items.length } });
		const chosen = menu.items[menu.index]!.value;
		if (chosen.startsWith("@")) {
			const text = `${chosen} `;
			return this.host.setChat({ editor: { text, cursor: text.length }, menu: null });
		}
		this.host.setChat({ editor: EMPTY_PODA_EDITOR, menu: null });
		this.runCommand(chosen.slice(1));
	}

	/** Earlier messages, as in a shell. Going past the newest one leaves the line empty. */
	private browseHistory(step: -1 | 1): void {
		if (this.history.length === 0) return;
		const next = this.historyAt === null ? (step === -1 ? this.history.length - 1 : null) : this.historyAt + step;
		if (next === null || next >= this.history.length) {
			this.historyAt = null;
			return this.edit(EMPTY_PODA_EDITOR);
		}
		this.historyAt = Math.max(0, next);
		const text = this.history[this.historyAt]!;
		this.edit({ text, cursor: Array.from(text).length });
	}

	private submit(): void {
		const raw = this.chat.editor.text;
		const parsed = parsePodaChatInput(raw);
		if (parsed.kind === "empty") return;
		// Before the history, the screen and any agent: what was typed is dropped, a command or a message.
		// The text as typed, and a command without its slash: a key may begin with one.
		if (this.deps.isSecret(raw) || (parsed.kind === "command" && this.deps.isSecret(raw.slice(raw.indexOf("/") + 1)))) {
			this.host.setChat({ editor: EMPTY_PODA_EDITOR, menu: null, secretInput: false });
			return this.say("error", "Eso parece contener una clave o un secreto: no lo envié ni lo guardé. Las claves se registran con /claves.");
		}
		if (parsed.kind === "message" && !this.deps.guardOk()) {
			this.host.setChat({ editor: EMPTY_PODA_EDITOR, menu: null, secretInput: false });
			return this.say("error", "No puedo comprobar que el mensaje no contenga tu clave registrada, porque no pude leerla. Regístrala de nuevo con /claves.");
		}
		this.history.push(raw);
		this.historyAt = null;
		this.dismissed = null;
		this.host.setChat({ editor: EMPTY_PODA_EDITOR, menu: null, secretInput: false });
		if (parsed.kind === "command") return this.runCommand(parsed.name);
		this.sendMessage(parsed.agent, parsed.text);
	}

	// ── lists to choose from ────────────────────────────────────────────────

	private openPicker(kind: PodaPicker["kind"]): void {
		if (this.chat.pending) return this.host.notify("Espera a que termine lo que está en marcha.");
		const { orchestrator: o, clis, agents } = this.chat;
		let items: PodaPickerItem[];
		let title: string;
		let hint = "↑↓ mover   Enter elegir   Esc cerrar";
		let filterable = false;
		let index = 0;
		if (kind === "cli") {
			title = "Terminal del orquestador";
			items = clis.map((cli) => ({ id: cli.name, label: `${cli.available ? "●" : "○"} ${cli.name}`, detail: !cli.available ? "no está instalada" : cli.clean ? "se abre limpia, con una sola herramienta" : "PODA todavía no sabe dejarla limpia", tone: !cli.available ? "dim" : cli.clean ? "good" : "warn" }));
			index = Math.max(0, clis.findIndex((cli) => cli.name === o.cli));
		} else if (kind === "model") {
			title = `Modelo de ${o.cli}`;
			filterable = true;
			hint = "↑↓ mover   Enter elegir   escribe otro modelo y Enter   Esc cerrar";
			items = podaModelsFor(o.cli, agents).map((model) => ({ id: model, label: model, detail: model === o.model ? "✓ actual" : "", tone: "good" }));
		} else if (kind === "effort") {
			title = `Esfuerzo de ${o.cli}`;
			items = podaEffortsFor(o.cli).map((effort) => ({ id: effort, label: effort, detail: effort === o.effort ? "✓ actual" : effort === "auto" ? "lo decide la CLI" : "", tone: "good" }));
			index = Math.max(0, items.findIndex((item) => item.id === o.effort));
		} else {
			title = `Flota IDU-PI · ${agents.length} perfiles`;
			filterable = true;
			hint = "↑↓ mover   Enter dirigir mensajes a este agente   Ctrl+O usarlo como orquestador   Esc cerrar";
			items = this.fleetItems(agents, "");
		}
		this.host.setChat({ picker: { kind, title, items, index, query: "", hint, filterable }, menu: null });
	}

	private fleetItems(agents: readonly PodaAgentInfo[], query: string): PodaPickerItem[] {
		const q = query.toLowerCase();
		return agents
			.filter((agent) => [agent.slot, agent.harness, agent.model, agent.role].join(" ").toLowerCase().includes(q))
			.map((agent) => ({ id: agent.slot, label: agent.slot, detail: `${agent.harness} · ${agent.model}${agent.effort ? ` · ${agent.effort}` : ""} · ${agent.role} · ${agent.canWrite ? "escribe" : "solo lee"}`, tone: "plain" }));
	}

	private pressPicker(input: string | undefined, key: PodaConversationKey): void {
		const picker = this.chat.picker!;
		const name = key.name ?? "";
		if (name === "escape") return this.host.setChat({ picker: null });
		if (name === "up" || name === "down") {
			const count = Math.max(1, picker.items.length);
			return this.host.setChat({ picker: { ...picker, index: (picker.index + (name === "up" ? -1 : 1) + count) % count } });
		}
		if (key.ctrl && name === "o" && picker.kind === "fleet") {
			const agent = this.chat.agents.find((candidate) => candidate.slot === picker.items[picker.index]?.id);
			return agent ? this.useAsOrchestrator(agent) : undefined;
		}
		if (name === "return" || name === "enter") {
			const item = picker.items[picker.index];
			return this.choose(picker, item?.id ?? (picker.kind === "model" && picker.query.trim() ? picker.query.trim() : null));
		}
		if (!picker.filterable) return;
		const query = name === "backspace" ? Array.from(picker.query).slice(0, -1).join("") : picker.query + podaTypedText(input, key);
		// A key typed into a search box is not taken in.
		if (query === picker.query || query.length > 200 || this.deps.isSecret(query)) return;
		const items = picker.kind === "fleet" ? this.fleetItems(this.chat.agents, query) : podaModelsFor(this.chat.orchestrator.cli, this.chat.agents).filter((model) => model.toLowerCase().includes(query.toLowerCase())).map((model): PodaPickerItem => ({ id: model, label: model, detail: model === this.chat.orchestrator.model ? "✓ actual" : "", tone: "good" }));
		this.host.setChat({ picker: { ...picker, query, items, index: 0 } });
	}

	private choose(picker: PodaPicker, id: string | null): void {
		this.host.setChat({ picker: null });
		if (!id) return;
		const o = this.chat.orchestrator;
		if (picker.kind === "cli") {
			const cli = this.chat.clis.find((candidate) => candidate.name === id);
			if (!cli?.available) return this.host.notify(`${id} no está instalada en este equipo.`);
			this.newSession({ cli: id, profile: "principal", model: podaModelsFor(id, this.chat.agents)[0] ?? o.model, effort: "auto" });
		} else if (picker.kind === "model") {
			this.host.setChat({ orchestrator: { ...o, model: id, profile: "principal" } });
			this.say("system", `Modelo: ${id}. Vale desde el siguiente mensaje; la sesión sigue.`);
		} else if (picker.kind === "effort") {
			this.host.setChat({ orchestrator: { ...o, effort: id } });
			this.say("system", `Esfuerzo: ${id}. Vale desde el siguiente mensaje.`);
		} else {
			this.sendMessage(id, "");
		}
	}

	private cycleEffort(): void {
		if (this.chat.pending) return;
		const efforts = podaEffortsFor(this.chat.orchestrator.cli);
		const next = efforts[(efforts.indexOf(this.chat.orchestrator.effort) + 1) % efforts.length]!;
		this.host.setChat({ orchestrator: { ...this.chat.orchestrator, effort: next } });
		this.host.notify(`Esfuerzo: ${next}`);
	}

	private useAsOrchestrator(agent: PodaAgentInfo): void {
		const cli = this.chat.clis.find((candidate) => candidate.name === agent.harness);
		this.host.setChat({ picker: null });
		this.newSession({ cli: agent.harness, profile: agent.slot, model: bare(agent.model), effort: agent.effort ?? "auto" });
		if (!cli?.clean) this.say("error", `Ojo: PODA todavía no abre «${agent.harness}» limpia, así que no podrá responder.`);
	}

	private newSession(config: PodaChatState["orchestrator"]): void {
		this.generation += 1;
		this.orchestratorSession = null;
		this.host.setChat({ orchestrator: config, context: null, agent: null });
		const clean = this.chat.clis.find((cli) => cli.name === config.cli)?.clean === true;
		this.say("system", `Sesión nueva: ${config.cli} · ${config.profile === "principal" ? "" : `${config.profile} · `}${config.model} · esfuerzo ${config.effort}. ${clean ? "Limpia: una sola herramienta, idu_do." : "PODA todavía no sabe dejar esta CLI limpia: no la abrirá."}`);
	}

	// ── commands ────────────────────────────────────────────────────────────

	private runCommand(name: string): void {
		const { chat } = this;
		switch (name) {
			case "terminal":
				return this.openPicker("cli");
			case "modelo":
				return this.openPicker("model");
			case "esfuerzo":
				return this.openPicker("effort");
			case "agentes":
				return this.openPicker("fleet");
			case "principal":
				this.host.setChat({ agent: null });
				return this.say("system", `Vuelves a hablar con el orquestador (${chat.orchestrator.cli}).`);
			case "capsula": {
				const o = chat.orchestrator;
				const clean = chat.clis.find((cli) => cli.name === o.cli)?.clean === true;
				return this.say("system", [`${o.cli} / ${o.profile} / ${o.model} / esfuerzo ${o.effort}`, clean ? "Perfil stock · única herramienta idu_do · 0 MCP externos · 0 skills · 0 plugins · sin memoria inicial · sin acceso a archivos ni terminal." : "PODA todavía no sabe dejar esta CLI limpia, así que no la abre."].join("\n"));
			}
			case "nueva":
				this.sessions.clear();
				return this.newSession(chat.orchestrator);
			case "limpia":
				// The specialists that already talk keep their context: a new mode means new conversations.
				this.generation += 1;
				this.sessions.clear();
				this.host.setChat({ clean: !chat.clean });
				return this.say("system", chat.clean ? "Los especialistas arrancan con todo su contexto (skills, MCP, extensiones). Gastan más." : "Los especialistas arrancan con cápsula limpia. Si su CLI no la admite, te lo diré.");
			case "estado":
				return void this.deps.info.status(this.deps.workingDir).then((lines) => this.say("system", lines.join("\n")), (err) => this.say("error", message(err)));
			case "cuota":
				return void this.deps.info.quota().then((lines) => this.say("system", lines.join("\n") || "Sin lecturas de cuota."), (err) => this.say("error", message(err)));
			case "sesiones": {
				try {
					return this.say("system", this.deps.info.sessions().join("\n") || "Sin sesiones.");
				} catch (err) {
					return this.say("error", message(err));
				}
			}
			case "misiones":
				return this.host.openMissions();
			case "claves":
				return this.host.openKeys();
			case "salir":
				return this.host.quit();
			case "ayuda":
				return this.say("system", [...PODA_COMMANDS.map(([command, detail]) => `${command.padEnd(11)} ${detail}`), "", "Enter enviar · ↑↓ mensajes anteriores · Alt+T terminal · Alt+M modelo · Shift+Tab esfuerzo · RePág/AvPág desplazar · Ctrl+C cancelar"].join("\n"));
			default:
				return this.say("error", `No existe /${name}. Escribe / para ver los comandos.`);
		}
	}

	// ── messages ────────────────────────────────────────────────────────────

	private sendMessage(ref: string | null, text: string): void {
		const { chat } = this;
		let target = chat.agent;
		if (ref) {
			const found = resolvePodaAgent(ref, chat.agents);
			if ("error" in found) return this.say("error", found.error);
			target = found.agent.slot;
			if (target !== chat.agent) {
				this.host.setChat({ agent: target });
				this.say("system", `Hablas con @${target}: ${found.agent.harness} · ${found.agent.model}${found.agent.effort ? ` · ${found.agent.effort}` : ""}, ${found.agent.canWrite ? "puede escribir en tu carpeta" : "solo lee"}. /principal vuelve al orquestador.`);
			}
		}
		if (!text) return;
		if (chat.pending) return this.host.notify(`${chat.pending.slot} sigue trabajando. Espera su respuesta o pulsa Ctrl+C.`);
		if (this.deps.isSecret(text)) return this.say("error", "Ese mensaje parece contener una clave o un secreto, así que no lo envié. Las claves se registran con /claves.");
		this.say("user", text, "Tú");
		if (target) return this.askSpecialist(target, text);
		this.askOrchestrator(text);
	}

	private finish(who: string, ok: boolean, text: string, notes: readonly string[], footer: string): void {
		const at = now();
		const added: PodaChatEntry[] = [
			...notes.map((note): PodaChatEntry => ({ kind: "system", who: "idu-pi", at, text: note })),
			{ kind: ok ? "agent" : "error", who, at, text: text || "(sin respuesta)" },
			...(ok ? [{ kind: "system", who: "", at, text: footer } as PodaChatEntry] : []),
		];
		this.host.setChat({ entries: [...this.chat.entries, ...added], pending: null, scroll: 0 });
	}

	private askOrchestrator(text: string): void {
		const config = this.chat.orchestrator;
		const generation = this.generation;
		this.host.setChat({ pending: { slot: config.cli, startedAt: Date.now(), bytes: 0 } });
		const call: PodaOrchestratorCall = this.deps.orchestrator.send({
			config,
			text,
			sessionId: this.orchestratorSession,
			workingDir: this.deps.workingDir,
			onActivity: ({ text: activity }) => this.say("tool", activity),
		});
		this.call = call;
		this.callDone = call.done;
		void call.done
			.catch((err) => ({ ok: false, text: message(err), slot: config.cli, harness: config.cli, model: config.model, sessionId: null, durationMs: 0, tokens: null, notes: [] as string[], contextTokens: null }))
			.then((reply) => {
				this.call = null;
				if (reply.ok && reply.sessionId && generation === this.generation) this.orchestratorSession = reply.sessionId;
				if (reply.contextTokens !== null && generation === this.generation) this.host.setChat({ context: reply.contextTokens });
				const tokens = reply.tokens ? ` · ${reply.tokens.input ?? "?"} de entrada, ${reply.tokens.output ?? "?"} de salida` : "";
				if (!reply.ok && reply.text.startsWith("No pude confirmar")) this.unconfirmedStops.push(reply.text);
				this.finish(config.cli, reply.ok, reply.text, reply.notes, `${config.cli} · ${config.model} · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}`);
			});
	}

	private askSpecialist(slot: string, text: string): void {
		const startedAt = Date.now();
		const generation = this.generation;
		this.host.setChat({ pending: { slot, startedAt, bytes: 0 } });
		const call: PodaAgentCall = this.deps.agents.send({
			slot,
			text,
			sessionId: this.sessions.get(slot) ?? null,
			clean: this.chat.clean,
			workingDir: this.deps.workingDir,
			onProgress: ({ bytes }) => {
				const { pending } = this.chat;
				if (pending) this.host.setChat({ pending: { ...pending, bytes } });
			},
		});
		this.call = call;
		this.callDone = call.done;
		void call.done
			.catch((err): Awaited<typeof call.done> => ({ ok: false, text: message(err), slot, harness: "", model: "", sessionId: null, durationMs: Date.now() - startedAt, tokens: null, notes: [] }))
			.then((reply) => {
				this.call = null;
				if (reply.ok && reply.sessionId && generation === this.generation) this.sessions.set(slot, reply.sessionId);
				const tokens = reply.tokens ? ` · ${reply.tokens.input ?? "?"} de entrada, ${reply.tokens.output ?? "?"} de salida` : "";
				if (!reply.ok && reply.text.startsWith("No pude confirmar")) this.unconfirmedStops.push(reply.text);
				this.finish(slot, reply.ok, reply.text, reply.notes, `${[reply.harness, reply.model].filter(Boolean).join(" · ")} · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}`);
			});
	}
}
