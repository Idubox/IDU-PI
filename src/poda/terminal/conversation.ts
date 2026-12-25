/**
 * PODA terminal — the conversation: the orchestrator of the session, the agents
 * of the fleet, the `/` and `@` menus and the lists to choose from.
 *
 * The text goes to the orchestrator, or to the specialist chosen with `@`,
 * exactly as it was typed.
 */
import { type PodaAgentCall, type PodaAgentInfo, type PodaAgentPort, resolvePodaAgent } from "./agents.js";
import { runSigns, shortDuration } from "./agent-runs.js";
import { claudeLiveMessagesEnabled, PODA_LIVE_MESSAGES_ENV, PodaTurnOutbox, type PodaHeldMessage, saveClaudeLiveMessagesPreference } from "./user-inbox.js";
import { adviceSummary } from "./advice.js";
import { podaCodeHash, podaScreenBuild, type PodaTurnBuild } from "./build-info.js";
import { correctedRun, LATELY_DAYS, learningSummary, readPodaDelegations, roleOf } from "./learning.js";
import { resultsSummary } from "./results.js";
import { taskDetail, tasksSummary } from "./task-view.js";
import { turnComparison } from "./turn-compare.js";
import { readArmario, type ArmarioRecord } from "./armario.js";
import { listArmarioInstructions } from "./armario-broker.js";
import { mochilaSummary, readMochila, removeMochilaItem, userMessageSources } from "./mochila.js";
import { getIduHome } from "../../config-defaults.js";
import { checkHarnessModelCompatibility, nextAvailableSlotName, parseModelSpec, ROLE_SLOT_DEFAULTS } from "../../fleets.js";
import { redactSecretsInText } from "../../security-scan.js";
import { needHash, outcomeOf, podaHistoryDays, sessionKey, type PodaDelegationLedger, type PodaDelegationRecord, type PodaSessionTotal, type PodaTurnRecord } from "./delegations.js";
import { isCorrection, turnLink } from "./intent.js";
import { within } from "./run-stop.js";
import { sharedPriceBook, turnCost as turnCostOf } from "./costs.js";
import { freeToRead, readSpendQuota, spendSource, type PodaAccountReading, type PodaSpendSource } from "./spend.js";
import { accountInput, accountOutput, accountSince, type TokenAccount } from "./token-accounting.js";
import { turnOfSession } from "./turn-usage.js";
import { COUNTS_WHOLE_SESSION } from "../../usage.js";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { detectDataFloor } from "../../data-tiers.js";
import { SPLASH_BOB_MS, SPLASH_MS } from "./duck.js";
import { EMPTY_PODA_EDITOR, editPodaInput, parsePodaChatInput, podaTypedText, type PodaEditorRange } from "./chat.js";
import type { PodaInfoPort } from "./info.js";
import { claudeNativeFallbackActive, PODA_CLIS, PODA_CLI_REFUSALS, PODA_DEFAULT_ORCHESTRATOR, type PodaOrchestratorCall, type PodaOrchestratorPort, type PodaOrchestratorReply, podaEffortsFor, podaModelsFor } from "./orchestrator.js";
import type { PodaInsightCall, PodaInsightPort } from "./insight.js";
import { planPodaUpdate, podaUpdateStateText, type PodaUpdater } from "./updates.js";
import type { PodaMouseEvent } from "./input.js";
import { trimSessionMessages, type PodaProjectMemory } from "./project-memory.js";
import { estimateTurnCostUsd } from "./model-catalog.js";
import { approveTest, approvedScripts, isManosOn, readPackageScripts, setManos } from "./manos.js";
import { accountOfOrchestrator, freshQuotaReading, limitAccountOf, limitsPathFor, QUOTA_ACCOUNTS, QUOTA_LIST_TIMEOUT_MS, quotaLimitsReport, updateQuotaLimit, type PodaQuotaReading, type QuotaReaderDeps } from "./limits.js";
import { editorSelectionFromPoints, selectedText, type PodaChatEntry, type PodaChatState, type PodaHeldState, type PodaHitAction, type PodaLayout, type PodaMenu, type PodaPaneName, type PodaPicker, type PodaPickerItem, type PodaPoint, type PodaProgress, type PodaSelection } from "./render.js";

/** Where Esc goes from a list opened from another one; the rest close. */
const PICKER_PARENT: { readonly [kind in PodaPicker["kind"]]?: PodaPicker["kind"] } = {
	"agent-actions": "fleet",
	"agent-model": "agent-actions",
	"agent-effort": "agent-actions",
	"agent-role": "agent-actions",
	"agent-harness": "agent-actions",
	"agent-permissions": "agent-actions",
	"fleet-list": "fleet",
	"fleet-actions": "fleet-list",
	"fleet-tier": "fleet-actions",
};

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
	/** The conversation in the last frame: how many lines it has and how many fit. Null before the first one. */
	chatView?(): { readonly lines: number; readonly rows: number } | null;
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
	/** The summary and the next message: optional, so that the conversation works without it. */
	readonly insight?: PodaInsightPort;
	/** Updates of what PODA uses. Optional: without it, /actualizaciones says so. */
	/** What PODA remembers of this project: its last orchestrator and the sessions it opened. Optional. */
	readonly memory?: PodaProjectMemory;
	/** PODA's record of delegations, for /aprendizaje. Optional: without it, the one in the IDU home. */
	readonly learning?: () => readonly PodaDelegationRecord[];
	/** PODA's armario record, for the shadow predictor comparison in /aprendizaje. Optional: the one in the IDU home. */
	readonly armario?: () => readonly ArmarioRecord[];
	/** Where a correction of the user is written. Optional: without it, corrections are not learned. */
	readonly delegations?: PodaDelegationLedger;
	/** Free quota readers and limit files, injectable for tests. */
	readonly limits?: QuotaReaderDeps;
	readonly updates?: Pick<PodaUpdater, "feed" | "auto" | "checking" | "pending" | "state" | "item" | "check" | "setAuto" | "notes" | "preview" | "request" | "cancel" | "queued">;
}

/** Exact agent slots named in the user's turn message, with or without @. */
/** The text without PODA's own cut markers, for comparing a short remembered version with a complete transcript. */
const tailCore = (text: string): string =>
	text
		.replace(/^… \[\d+ earlier messages? omitted: \d+ characters\]\n\n/, "")
		.replace(/\n… \[cut: \d+ characters\]$/, "")
		.trimEnd();

const sameTailMessage = (a: { readonly role: string; readonly text: string }, b: { readonly role: string; readonly text: string }): boolean => {
	if (a.role !== b.role) return false;
	if (a.text === b.text) return true;
	const left = tailCore(a.text);
	const right = tailCore(b.text);
	if (left === right) return true;
	if (Math.min(left.length, right.length) < 20) return false;
	return left.startsWith(right) || right.startsWith(left);
};

/**
 * Combines what PODA remembers of a session with the CLI's own transcript: aligned messages appear once, with the complete
 * text (the longer one), and messages only one side has are kept in order. Never shows the final message twice.
 */
export function mergeSessionTail(
	saved: readonly { readonly role: "user" | "assistant"; readonly text: string }[],
	transcript: readonly { readonly role: "user" | "assistant"; readonly text: string }[],
): { readonly role: "user" | "assistant"; readonly text: string }[] {
	if (transcript.length === 0) return trimSessionMessages(saved);
	if (saved.length === 0) return trimSessionMessages(transcript);
	const rows = saved.length;
	const cols = transcript.length;
	const lcs: number[][] = Array.from({ length: rows + 1 }, () => Array.from({ length: cols + 1 }, () => 0));
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = cols - 1; j >= 0; j--) {
			lcs[i]![j] = sameTailMessage(saved[i]!, transcript[j]!) ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
		}
	}
	const pairs: [number, number][] = [];
	let i = 0;
	let j = 0;
	while (i < rows && j < cols) {
		if (sameTailMessage(saved[i]!, transcript[j]!)) {
			pairs.push([i, j]);
			i += 1;
			j += 1;
		} else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) i += 1;
		else j += 1;
	}
	const merged: { role: "user" | "assistant"; text: string }[] = [];
	let si = 0;
	let tj = 0;
	for (const [pi, pj] of pairs) {
		while (si < pi) merged.push(saved[si++]!);
		while (tj < pj) merged.push(transcript[tj++]!);
		const fromSaved = saved[pi]!;
		const fromTranscript = transcript[pj]!;
		const coreTranscript = tailCore(fromTranscript.text).length;
		const coreSaved = tailCore(fromSaved.text).length;
		merged.push({ role: fromTranscript.role, text: coreTranscript >= coreSaved ? fromTranscript.text : fromSaved.text });
		si = pi + 1;
		tj = pj + 1;
	}
	while (tj < cols) merged.push(transcript[tj++]!);
	while (si < rows) merged.push(saved[si++]!);
	return trimSessionMessages(merged);
}

/** Exact agent slots named in the user's turn message, with or without @. */
export function namedAgentSlots(text: string, slots: readonly string[]): string[] {
	const lower = text.toLowerCase();
	return slots.filter((slot) => {
		const escaped = slot.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return escaped.length > 0 && new RegExp(`(^|[^a-z0-9_-])@?${escaped}($|[^a-z0-9_-])`).test(lower);
	});
}

/** What agents read and wrote, in one phrase, or null when none of them said. */
export function agentTokens(runs: readonly { readonly tokens?: { readonly input: number | null; readonly output: number | null; readonly cached: number | null } | null }[]): string | null {
	let input: number | null = null;
	let output: number | null = null;
	let cached: number | null = null;
	let counted = 0;
	for (const run of runs) {
		if (!run.tokens) continue;
		counted += 1;
		if (run.tokens.input !== null) input = (input ?? 0) + run.tokens.input;
		if (run.tokens.output !== null) output = (output ?? 0) + run.tokens.output;
		if (run.tokens.cached !== null) cached = (cached ?? 0) + run.tokens.cached;
	}
	if (counted === 0) return null;
	const n = (value: number): string => value.toLocaleString("es");
	const show = (value: number | null): string => (value === null ? "?" : n(value));
	return `${show(input)} de entrada${cached !== null && cached > 0 ? ` (${n(cached)} de caché)` : ""}, ${show(output)} de salida`;
}

export const PODA_COMMANDS: readonly (readonly [string, string])[] = [
	["/terminal", "Cambiar CLI del orquestador"],
	["/modelo", "Elegir modelo"],
	["/esfuerzo", "Ajustar esfuerzo"],
	["/agentes", "Gestionar la flota PODA (agentes, modelo, esfuerzo, función, CLI, permisos, flotas)"],
	["/flotas", "Cambiar, vincular o configurar nivel de datos de una flota PODA"],
	["/trabajando", "Agentes que trabajan ahora: abrir su terminal"],
	["/sugerencias", "Resumen de la sesión y sugerencia de lo próximo (llamada pequeña a haiku)"],
	["/ir", "Ir a la terminal de un agente: /ir work-1"],
	["/detener", "Detener un agente que trabaja: /detener work-1"],
	["/resumen", "Sesiones anteriores de esta CLI: retomar una"],
	["/cambios", "Archivos modificados del proyecto y su diff"],
	["/manos", "El orquestador edita y prueba lo pequeño sin agentes: /manos si | no"],
	["/mensajes", "Cómo llega a Claude lo que escribes a mitad de turno: /mensajes directo | normal"],
	["/mochila", "Lo que lleva idu_do: herramientas, skills y cómo se usan"],
	["/ramas", "Ramas del proyecto"],
	["/issues", "Issues abiertos en GitHub"],
	["/pr", "Pull requests abiertos en GitHub"],
	["/pruebas", "Aprobar un script de package.json para idu_do test"],
	["/copiar", "Copiar al portapapeles la última respuesta"],
	["/uso", "Número de sesión, contexto, costo y consumo de los agentes"],
	["/limite", "Plan, cuota restante y máximo por turno por cuenta; /limite <cuenta> <porcentaje|no>"],
	["/aprendizaje", "Lo que PODA aprendió de las delegaciones: pellizcos, auditorías, repeticiones, cómo le va a cada agente"],
	["/resultados", "Eficiencia, calidad, costo y tareas recientes; /resultados <número> abre el desglose de una, /resultados versiones compara cómo van los turnos con cada PODA"],
	["/recargar", "Volver a leer flota, CLIs, cambios y agentes"],
	["/principal", "Volver a hablar con el orquestador"],
	["/capsula", "Ver la sesión limpia"],
	["/nueva", "Sesión nueva: limpia la conversación"],
	["/limpia", "Cápsula limpia de los especialistas"],
	["/actualizaciones", "Actualizaciones de lo que usa PODA: novedades, comprobar, aplicar, automático"],
	["/update", "Igual que /actualizaciones"],
	["/estado", "CLIs y flota de idu-pi"],
	["/cuota", "Cuota por CLI y proveedor con clave, más tokens usados en PODA"],
	["/sesiones", "Sesiones de idu-pi de todas tus carpetas"],
	["/misiones", "Misiones de PODA: historial y ensayo"],
	["/claves", "Registrar la clave de Command Code"],
	["/ayuda", "Atajos y comandos"],
	["/salir", "Cerrar PODA"],
];

const isWorking = (run: { readonly status: string }): boolean => run.status === "running" || run.status === "pending";
const localStamp = (iso: string): string => {
	const date = new Date(iso);
	const two = (value: number): string => String(value).padStart(2, "0");
	return `${two(date.getDate())}/${two(date.getMonth() + 1)} ${two(date.getHours())}:${two(date.getMinutes())}`;
};
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** The most that can be typed or pasted. Everything below is compared with the registered keys in full. */
const MAX_INPUT_CHARS = 200_000;
const SECRET_COPY_NOTICE = "No copio mientras parece una clave: bórralo y registra la clave con /claves.";
/** How often the agents at work are looked at for signs that something is wrong: it reads their logs. */
const SIGNS_EVERY_MS = 15_000;
/** When a turn ends by itself, how long its agents have to end by themselves (their record may still be being written) before they are stopped. */
const TURN_END_GRACE_MS = 3_000;
const TURN_END_LOOK_MS = 250;
const now = (): string => new Date().toISOString();
/** "hace 5 min", "hace 2 h", "hace 3 días". */
export function ago(atMs: number, nowMs = Date.now()): string {
	const minutes = Math.max(0, Math.round((nowMs - atMs) / 60_000));
	if (!Number.isFinite(minutes)) return "hace un momento";
	if (minutes < 1) return "hace un momento";
	if (minutes < 60) return `hace ${minutes} min`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `hace ${hours} h`;
	return `hace ${Math.round(hours / 24)} días`;
}
const bare = (model: string): string => model.replace(/^[^/]+\//, "");

export class PodaConversation {
	/** Session of each specialist, so that it remembers the conversation. */
	private readonly sessions = new Map<string, string>();
	private orchestratorSession: string | null = null;
	/** What the session of the last turn had spent when it ended, for a CLI that only says that. */
	private sessionTotal: PodaSessionTotal | null = null;
	private sessionTotalAt = 0;
	private call: { cancel(): void } | null = null;
	private callDone: Promise<unknown> | null = null;
	/** Written in every run that this screen or its orchestrator starts: a run is this screen's because it says so, not because of its time. */
	private readonly terminalId = randomBytes(4).toString("hex");
	/** What each agent of this screen read and wrote, by run. */
	private readonly spent = new Map<string, { readonly input: number | null; readonly output: number | null; readonly cached: number | null }>();
	private turn = 0;
	private currentTurn: string | null = null;
	/** The last turn of the orchestrator, the one a correction of the user is about. */
	private lastOrchestratorTurn: { readonly parent: string; readonly epoch: number; readonly task: string; readonly said: string } | null = null;
	/** Writes the record of a turn that ended and still waits for its last quota reading. */
	private flushTurn: (() => void) | null = null;
	/** Grows when another conversation starts (/nueva, a resumed session); /limpia keeps the conversation. */
	private conversationEpoch = 0;
	private cancelledTurn: string | null = null;
	/** The stops going on, by turn: the one of a turn that ended does not hold the one of the turn that is being cancelled. */
	private readonly stops = new Map<string, Promise<void>>();
	/** The turn of the orchestrator that goes on, and what the user writes to it meanwhile. */
	private live: { readonly turnId: string; readonly outbox: PodaTurnOutbox; native?: boolean; call?: PodaOrchestratorCall; returned?: number } | null = null;
	/** What was already pointed out of each agent at work, so that it is said once until it changes. */
	private readonly warned = new Map<string, { readonly idle: boolean; readonly action: string | null }>();
	/** Last action read from each agent at work, from the same log read as its signs. */
	private readonly runActions = new Map<string, string | null>();
	/** Last public advance read from each run, and when its text last changed. */
	private readonly runAdvances = new Map<string, { readonly text: string; readonly at: number }>();
	/** One-line result summary of finished runs, read once each, bounded to the listed runs. */
	private readonly runSummaries = new Map<string, string>();
	private readonly summaryRead = new Set<string>();
	/** Last progress line of the orchestrator of this turn. */
	private orchestratorProgress: string | null = null;
	private lastSignsAt = 0;
	/** Runs that could not be confirmed stopped. Each is said once. */
	private readonly unresolvedRuns = new Set<string>();
	/** The highest data tier that anything the user said asks for. A delegation never goes below it. */
	private dataFloor: "normal" | "critico" = "normal";
	/** idu_do edits and runs the project's checks by itself, unless the user said `/manos no` in this folder. */
	private manosActive(): boolean {
		try {
			return isManosOn(this.deps.workingDir);
		} catch {
			return false;
		}
	}
	private lastSessions: readonly { id: string; origin: "sdk" | "cli" }[] = [];
	/** Whether someone worked since the changes of the project were last read with nobody at work. */
	private wasBusy = false;
	private dragging: { pane: PodaPaneName; anchor: PodaPoint; moved: boolean; rows: readonly string[] } | null = null;
	/** Call group whose opening anchored the view, while the user has not scrolled since. */
	private callsAnchor: string | null = null;
	/** What each CLI says it can use. Pi and gentle-shell share one list. */
	private readonly listedModels = new Map<string, readonly string[]>();
	private modelsAsked = false;

	private modelsOf(cli: string): readonly string[] {
		return podaModelsFor(cli, this.chat.agents, this.listedModels.get(cli === "gentle-shell" ? "pi" : cli) ?? []);
	}

	/** Reads, once and in the background, the models that the CLIs list themselves. */
	public loadModels(): void {
		if (this.modelsAsked || !this.deps.orchestrator.models) return;
		this.modelsAsked = true;
		for (const cli of ["pi", "opencode", "commandcode", "antigravity"]) {
			void this.deps.orchestrator.models(cli).then(
				(models) => {
					this.listedModels.set(cli, models);
					const current = this.chat.orchestrator.cli === "gentle-shell" ? "pi" : this.chat.orchestrator.cli;
					if (this.chat.picker?.kind === "model" && current === cli) this.openPicker("model");
				},
				() => undefined,
			);
		}
	}
	private insightCall: PodaInsightCall | null = null;
	private insightAsked = 0;
	private lastRunsAt = 0;
	private lastChangesAt = 0;
	private lastQuotasAt = 0;
	private readingQuotas = false;
	private readingChanges = false;
	private runsSignature = "";
	private readonly costed = new Set<string>();
	private stopConfirm: string | null = null;
	/** Stops that could not be confirmed: the screen may be gone when they are known, so they are kept to be said at the end. */
	private readonly unconfirmedStops: string[] = [];
	/** Changes when the conversation starts again, so that an answer that was still coming cannot bring the old one back. */
	private generation = 0;
	private readonly history: string[] = [];
	private historyAt: number | null = null;
	/** What the user typed in this screen since it was opened: the only texts whose URLs can authorize an add. */
	private readonly typedUserTexts: string[] = [];
	/** The text for which the user closed the menu. */
	private dismissed: string | null = null;

	public constructor(
		private readonly host: PodaConversationHost,
		private readonly deps: PodaConversationDeps,
	) {}

	public initialChat(): PodaChatState {
		if (this.deps.delegations) podaScreenBuild();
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
		const o = this.restoredOrchestrator(clis) ?? PODA_DEFAULT_ORCHESTRATOR;
		entries.unshift(this.welcome(o));
		return { entries, fresh: true, splashAt: Date.now(), inspector: { visible: true, fleetOpen: false, changesOpen: false, scroll: 0 }, runs: [], changes: [], changesStale: false, cost: 0, selection: null, recap: null, suggestion: null, insights: this.deps.insight !== undefined, viewer: null, editor: EMPTY_PODA_EDITOR, agent: null, agents, clean: true, orchestrator: o, secretInput: false, clis, picker: null, menu: null, context: null, contextLimit: null, contextModel: null, workspace: { dir: this.deps.workingDir, branch: this.deps.branch }, pending: null, progress: null, scroll: 0 };
	}

	/** The orchestrator of the last opening in this project, if its CLI is still here and PODA can open it clean. */
	private restoredOrchestrator(clis: PodaChatState["clis"]): PodaChatState["orchestrator"] | null {
		try {
			const saved = this.deps.memory?.orchestrator() ?? null;
			const cli = saved ? clis.find((candidate) => candidate.name === saved.cli) : undefined;
			return saved && cli?.available && cli.clean ? saved : null;
		} catch {
			return null;
		}
	}

	/** Kept for the next opening of PODA in this project. */
	private rememberOrchestrator(): void {
		try {
			this.deps.memory?.saveOrchestrator(this.chat.orchestrator);
		} catch {
			// Only the next opening loses it.
		}
	}

	private welcome(o: PodaChatState["orchestrator"]): PodaChatEntry {
		const stockNote = new Set(["codex", "mcode", "commandcode", "antigravity"]).has(o.cli)
			? "Sesión stock con idu_do y herramientas internas propias (sin MCP externos, skills ni memoria del usuario)."
			: "Sesión limpia con una sola herramienta: idu_do, que delega en la flota.";
		return { kind: "system", who: "PODA", at: now(), text: `Orquestador ${o.cli} · ${o.model} · esfuerzo ${o.effort}. ${stockNote} Escribe tu tarea; @ dirige un mensaje a un agente; / muestra los comandos.` };
	}

	/** True when something was running and now it was told to stop. */
	public cancel(): boolean {
		if (!this.call) return false;
		this.call.cancel();
		// What the orchestrator started in this turn does not go on alone: read now, from the runs, who is its own.
		this.cancelledTurn = this.currentTurn;
		this.chainStop(this.currentTurn);
		if (this.live) {
			const held = this.live.outbox.withdraw();
			this.live.returned = (this.live.returned ?? 0) + held.length;
			this.giveBack(held);
		}
		return true;
	}

	/** True while something runs or is being stopped: leaving has to wait for it. */
	public get busy(): boolean {
		return this.call !== null || this.stops.size > 0;
	}

	/** The stops of a turn are one after another, so that none is lost under the next. */
	private chainStop(turn: string | null, graceMs = 0): void {
		if (turn === null) return;
		const previous = this.stops.get(turn) ?? Promise.resolve();
		const next: Promise<void> = previous.then(() => this.stopTurnRuns(turn, graceMs)).finally(() => {
			if (this.stops.get(turn) === next) this.stops.delete(turn);
		});
		this.stops.set(turn, next);
	}

	/** Stops the runs that a turn started, those that do not end by themselves in `graceMs`, and says what it could not confirm. Never throws. */
	private async stopTurnRuns(turn: string, graceMs: number): Promise<void> {
		const working = (): string[] => this.deps.info.runs(this.terminalId).filter((run) => run.turnId === turn && isWorking(run)).map((run) => run.runId);
		try {
			const until = Date.now() + graceMs;
			let owned = working();
			while (owned.length > 0 && Date.now() < until) {
				await new Promise((resume) => setTimeout(resume, TURN_END_LOOK_MS));
				owned = working();
			}
			if (owned.length === 0) return;
			const unresolved = await this.deps.info.stopRuns(owned).catch(() => owned);
			for (const id of unresolved) {
				if (this.unresolvedRuns.has(id)) continue;
				this.unresolvedRuns.add(id);
				this.unconfirmedStops.push(`No pude confirmar que se detuviera la ejecución ${id}, que el orquestador había empezado. Puede seguir gastando.`);
			}
		} catch (err) {
			this.unconfirmedStops.push(`No pude leer qué agentes había empezado el orquestador, así que no sé si alguno sigue gastando: ${message(err)}`);
		}
	}

	/** Reads what changes by itself: the agents that work and the files of the project. Cheap to call often. */
	public poll(nowMs: number, force = false): void {
		if (this.live) this.markHeld(this.live.outbox.collect(), "delivered");
		if (force || nowMs - this.lastRunsAt >= 1_500) {
			this.lastRunsAt = nowMs;
			try {
				const runs = this.deps.info.runs(this.terminalId);
				this.boundRunMaps(runs);
				this.rememberFinished(runs);
				// The figures of an agent at work change by themselves: they are part of what is drawn.
				const signature = JSON.stringify(runs.map((run) => [run.runId, run.status, run.bytes, run.tokens?.input ?? null, run.tokens?.output ?? null, run.lastActivityAt ?? null]));
				if (signature !== this.runsSignature) {
					this.runsSignature = signature;
					let cost = this.chat.cost;
					for (const run of runs) {
						// Kept here, not read back from the list: the list only holds the latest runs, and what was spent stays spent.
						if (run.tokens) this.spent.set(run.runId, run.tokens);
						if (run.costUsd !== null && run.status !== "running" && run.status !== "pending" && !this.costed.has(run.runId)) {
							this.costed.add(run.runId);
							cost += run.costUsd;
						}
					}
					this.host.setChat({ runs, cost });
				}
				if (force || nowMs - this.lastSignsAt >= SIGNS_EVERY_MS) {
					this.lastSignsAt = nowMs;
					this.pointOut(runs, nowMs);
				}
				const viewer = this.chat.viewer;
				if (viewer?.runId) {
					const output = this.deps.info.runOutput(viewer.runId);
					this.rememberAdvance(viewer.runId, output.progress, nowMs);
					const lines = this.viewerLines(viewer.runId, output, runs, nowMs);
					if (JSON.stringify(lines) !== JSON.stringify(viewer.lines)) this.host.setChat({ viewer: { ...viewer, lines } });
				}
				this.refreshProgress(nowMs);
			} catch {
				// A run that cannot be read is not a reason to stop drawing.
			}
		}
		// Each reading starts git twice: often while someone may be writing, and seldom while nobody works.
		const busy = this.chat.pending !== null || this.chat.runs.some((run) => run.status === "running" || run.status === "pending");
		if (busy) this.wasBusy = true;
		// What was written at the end of the work is read at once.
		const ended = this.wasBusy && !busy;
		if ((force || ended || nowMs - this.lastChangesAt >= (busy ? 6_000 : 30_000)) && !this.readingChanges) {
			this.wasBusy = busy;
			this.lastChangesAt = nowMs;
			this.readingChanges = true;
			void this.deps.info
				.changes(this.deps.workingDir)
				.then((changes) => {
					if (JSON.stringify(changes) !== JSON.stringify(this.chat.changes) || this.chat.changesStale) this.host.setChat({ changes, changesStale: false });
				})
				.catch(() => {
					if (!this.chat.changesStale) this.host.setChat({ changesStale: true });
				})
				.finally(() => void (this.readingChanges = false));
		}
		if (this.deps.info.providerQuotas && (force || nowMs - this.lastQuotasAt >= 60_000) && !this.readingQuotas) {
			this.lastQuotasAt = nowMs;
			this.readingQuotas = true;
			void this.deps.info
				.providerQuotas()
				.then((providerQuotas) => {
					// A refresh that returns nothing (or fails) never wipes the rows already shown.
					if (providerQuotas.length === 0) return;
					if (JSON.stringify(providerQuotas) !== JSON.stringify(this.chat.providerQuotas ?? [])) this.host.setChat({ providerQuotas });
				})
				.catch(() => {
					// Keep previous quotas if a refresh fails.
				})
				.finally(() => void (this.readingQuotas = false));
		}
	}

	/** Keeps the per-run maps bounded to the runs that are still listed. */
	private boundRunMaps(runs: PodaChatState["runs"]): void {
		const listed = new Set(runs.map((run) => run.runId));
		for (const id of this.runAdvances.keys()) if (!listed.has(id)) this.runAdvances.delete(id);
		for (const id of this.runSummaries.keys()) if (!listed.has(id)) this.runSummaries.delete(id);
		for (const id of this.summaryRead) if (!listed.has(id)) this.summaryRead.delete(id);
	}

	/** The advance's time only moves when its text changes. */
	private rememberAdvance(runId: string, progress: string | null | undefined, nowMs: number): void {
		const text = typeof progress === "string" ? progress.trim() : "";
		if (!text) return;
		if (this.runAdvances.get(runId)?.text === text) return;
		this.runAdvances.set(runId, { text, at: nowMs });
	}

	/** One line of a finished run's result, secrets hidden and bounded. */
	private rememberSummary(runId: string, text: string): void {
		for (const raw of text.split(/\r?\n/)) {
			const line = raw.trim();
			if (!line || line.startsWith("```") || /^\(sin respuesta/.test(line)) continue;
			const flat = redactSecretsInText(line.replace(/\s+/g, " ").trim());
			if (!flat) continue;
			this.runSummaries.set(runId, flat.length > 160 ? `${flat.slice(0, 159)}…` : flat);
			return;
		}
	}

	private viewerLines(runId: string, output: { readonly status: string; readonly text: string; readonly activity?: readonly string[] }, runs: PodaChatState["runs"], nowMs: number): string[] {
		const activity = output.activity ?? [];
		const run = runs.find((candidate) => candidate.runId === runId) ?? this.chat.runs.find((candidate) => candidate.runId === runId);
		const meta: string[] = [`Estado: ${output.status}`];
		const advance = this.runAdvances.get(runId);
		if (advance) meta.push(`Último avance: ${advance.text} (hace ${shortDuration(Math.max(0, nowMs - advance.at))})`);
		if (run && typeof run.lastActivityAt === "number") meta.push(`Última actividad: hace ${shortDuration(Math.max(0, nowMs - run.lastActivityAt))}`);
		if (run && isWorking(run)) {
			const started = Date.parse(run.startedAt);
			if (Number.isFinite(started) && started > 0) meta.push(`Tiempo total: ${shortDuration(Math.max(0, nowMs - started))}`);
		}
		return [...meta, "", ...(activity.length ? ["Lo que hizo (lo último):", ...activity, "", "Respuesta:"] : []), ...output.text.split("\n")];
	}

	/** One short fixed row for what works now, built from the data already read: no log is read here. */
	private refreshProgress(nowMs = Date.now()): void {
		const chat = this.chat;
		const pending = chat.pending;
		if (!pending) {
			if (chat.progress) this.host.setChat({ progress: null });
			return;
		}
		const working = chat.runs.filter(isWorking);
		const workingIds = new Set(working.map((run) => run.runId));
		for (const id of this.runActions.keys()) if (!workingIds.has(id)) this.runActions.delete(id);
		const activityAt = (run: PodaChatState["runs"][number]): number => run.lastActivityAt ?? (Date.parse(run.startedAt) || 0);
		let progress: PodaProgress;
		if (working.length > 0) {
			const recent = [...working].sort((a, b) => activityAt(b) - activityAt(a) || (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0))[0]!;
			const started = Date.parse(recent.startedAt);
			const advance = this.runAdvances.get(recent.runId) ?? null;
			progress = {
				kind: "agent",
				slot: recent.slot,
				startedAt: Number.isFinite(started) && started > 0 ? started : pending.startedAt,
				action: this.runActions.get(recent.runId) ?? null,
				lastActivityAt: recent.lastActivityAt ?? (Number.isFinite(started) && started > 0 ? started : pending.startedAt),
				advance: advance?.text ?? null,
				advanceAt: advance?.at ?? null,
				more: working.length - 1,
			};
		} else {
			progress = { kind: "orchestrator", slot: pending.slot, startedAt: pending.startedAt, more: 0, text: this.orchestratorProgress };
		}
		if (JSON.stringify(progress) !== JSON.stringify(chat.progress)) this.host.setChat({ progress });
	}

	/** One line of each finished run's result, read once and kept while the run is listed. */
	private rememberFinished(runs: PodaChatState["runs"]): void {
		for (const run of runs) {
			if (isWorking(run) || this.summaryRead.has(run.runId)) continue;
			this.summaryRead.add(run.runId);
			try {
				const output = this.deps.info.runOutput(run.runId);
				this.rememberSummary(run.runId, output.text);
			} catch {
				// Its summary is simply not known.
			}
		}
	}

	/** Says, once until it changes, that an agent writes nothing for long or repeats itself. Nothing is stopped for it. */
	private pointOut(runs: PodaChatState["runs"], nowMs: number): void {
		const working = runs.filter(isWorking);
		for (const id of this.warned.keys()) if (!working.some((run) => run.runId === id)) this.warned.delete(id);
		for (const run of working) {
			let activity: readonly string[] = [];
			try {
				const output = this.deps.info.runOutput(run.runId);
				activity = output.activity ?? [];
				this.rememberAdvance(run.runId, output.progress, nowMs);
			} catch {
				// Its log cannot be read now: only its silence is known.
			}
			const lastAction = [...activity].reverse().find((line) => line.startsWith("→ "));
			this.runActions.set(run.runId, lastAction ? lastAction.slice(2) : null);
			const signs = runSigns({ idleMs: run.lastActivityAt ? nowMs - run.lastActivityAt : 0, activity });
			const before = this.warned.get(run.runId);
			this.warned.set(run.runId, { idle: signs.idleMs !== null, action: signs.repeated?.action ?? null });
			const what = [
				...(signs.idleMs !== null && !before?.idle ? [`lleva ${shortDuration(signs.idleMs)} sin actividad: puede estar atascado o solo pensando`] : []),
				...(signs.repeated && before?.action !== signs.repeated.action ? [`repitió ${signs.repeated.times} veces seguidas la misma acción (${signs.repeated.action})`] : []),
			];
			if (what.length > 0) this.say("system", `⚠ ${run.slot} ${what.join(" y ")}. Sigue en marcha: /ir ${run.slot} lo muestra, /detener ${run.slot} lo para.`);
		}
	}

	/** True while the duck moves. */
	public splashing(nowMs: number): boolean {
		return this.chat.fresh && nowMs - this.chat.splashAt < SPLASH_MS + SPLASH_BOB_MS + 200;
	}

	/** True while the screen has something that moves: the duck, an agent at work. */
	public animating(nowMs: number): boolean {
		return this.splashing(nowMs) || this.chat.pending !== null || this.chat.runs.some((run) => run.status === "running" || run.status === "pending");
	}

	public unconfirmed(): readonly string[] {
		return this.unconfirmedStops;
	}

	/** Stops what runs and waits until it really ended, or until it says it could not confirm it. */
	public async cancelAndWait(): Promise<void> {
		this.flushTurn?.();
		this.stopInsight();
		if (this.call) {
			this.cancel();
			await this.callDone?.catch(() => undefined);
			// PODA is closing: the turn is written with the readings there are.
			await Promise.resolve();
			this.flushTurn?.();
			// The orchestrator is gone now, so nothing new starts: a second look catches what began as it died.
			this.chainStop(this.cancelledTurn);
		}
		await Promise.all(this.stops.values());
	}

	private get chat(): PodaChatState {
		return this.host.chat();
	}

	private say(kind: PodaChatEntry["kind"], text: string, who = "PODA", held?: PodaChatEntry["held"], turnId?: string): void {
		// The first thing the user says ends the welcome.
		// What the user writes brings the end back; what arrives while they read above does not move them.
		this.host.setChat({ entries: [...this.chat.entries, { kind, who, text, at: now(), ...(held ? { held } : {}), ...(turnId ? { turnId } : {}) }], ...(kind === "user" ? { fresh: false, scroll: 0, scrollBase: null } : {}) });
	}

	/** Moves the conversation by lines, up when positive. Once the user leaves its end, lines that arrive do not move it. */
	private scrollChat(lines: number): void {
		const { scroll, scrollBase } = this.chat;
		const anchored = typeof scrollBase === "number";
		if (!anchored && scroll === 0 && lines <= 0) return;
		const view = this.host.chatView?.() ?? null;
		if (view === null) {
			this.callsAnchor = null;
			return this.host.setChat({ scroll: Math.max(0, scroll + lines), scrollBase: null });
		}
		const base = anchored ? scrollBase : view.lines;
		const from = anchored ? scroll : 0;
		// At most until the first line is at the top; back at the newest one, it follows the end again.
		const next = Math.min(from + lines, base - Math.min(view.rows, view.lines));
		this.callsAnchor = null;
		if (next <= 0 && base - next >= view.lines) return this.host.setChat({ scroll: 0, scrollBase: null });
		this.host.setChat({ scroll: next, scrollBase: base });
	}

	// ── keys ────────────────────────────────────────────────────────────────

	public press(input: string | undefined, key: PodaConversationKey): void {
		const name = key.name ?? "";
		const selection = this.chat.selection;
		let editorSelection: PodaEditorRange | null = selection?.pane === "editor" ? { anchor: selection.anchor, focus: selection.focus } : null;
		const paneSelection = selection !== null && selection.pane !== "editor";
		if (paneSelection) this.host.setChat({ selection: null });
		const clearEditorSelection = (): void => {
			if (editorSelection) this.host.setChat({ selection: null });
			editorSelection = null;
		};
		// Deleting a selection of the conversation removes only that selection; the editor stays as it is.
		if (paneSelection && (name === "backspace" || name === "delete")) return;
		// The suggestion is taken with Tab, or with → at the end of an empty line, never with Shift.
		if (!this.chat.menu && !this.chat.picker && !this.chat.viewer && this.chat.editor.text === "" && this.chat.insights && this.chat.suggestion && ((name === "tab" && !key.shift) || (name === "right" && !key.shift))) {
			clearEditorSelection();
			const text = this.chat.suggestion;
			return this.edit({ text, cursor: Array.from(text).length });
		}
		if (key.meta) {
			clearEditorSelection();
			if (name === "t") return this.openPicker("cli");
			if (name === "m") return this.openPicker("model");
			if (name === "a") return this.openPicker("runs");
			if (name === "b") return this.host.setChat({ inspector: { ...this.chat.inspector, visible: !this.chat.inspector.visible } });
			if (name === "f") return this.host.setChat({ inspector: { ...this.chat.inspector, fleetOpen: !this.chat.inspector.fleetOpen, scroll: 0 } });
			if (name === "up" || name === "down") return this.host.setChat({ inspector: { ...this.chat.inspector, scroll: Math.max(0, this.chat.inspector.scroll + (name === "up" ? -3 : 3)) } });
		}
		if (key.shift && name === "tab") {
			clearEditorSelection();
			return this.cycleEffort();
		}
		if (this.chat.viewer && !this.chat.picker) {
			clearEditorSelection();
			return this.pressViewer(name);
		}
		if (this.chat.picker) {
			clearEditorSelection();
			return this.pressPicker(input, key);
		}
		if (this.chat.menu && ["up", "down", "tab", "return", "enter", "escape"].includes(name) && !key.shift) {
			clearEditorSelection();
			return this.pressMenu(name);
		}
		if (name === "pageup" || name === "pagedown") {
			clearEditorSelection();
			return this.scrollChat(name === "pageup" ? 8 : -8);
		}
		if (name === "end" && !key.shift && (key.ctrl || (!editorSelection && (typeof this.chat.scrollBase === "number" || this.chat.scroll > 0)))) {
			clearEditorSelection();
			this.callsAnchor = null;
			return this.host.setChat({ scroll: 0, scrollBase: null });
		}
		if (name === "return" || name === "enter") {
			clearEditorSelection();
			return this.submit();
		}
		if (name === "escape") {
			clearEditorSelection();
			this.historyAt = null;
			return this.edit(EMPTY_PODA_EDITOR);
		}
		if (name === "up" || name === "down") {
			clearEditorSelection();
			return this.browseHistory(name === "up" ? -1 : 1);
		}
		if (name === "tab") {
			clearEditorSelection();
			return;
		}
		this.historyAt = null;
		const edited = editPodaInput(this.chat.editor, key, podaTypedText(input, key), editorSelection);
		this.edit(edited, edited.selection ?? null);
	}

	/** What the mouse did, read against what the last frame drew. */
	public mouse(event: PodaMouseEvent, layout: PodaLayout): void {
		const paneAt = layout.panes.find((pane) => event.row >= pane.top && event.row < pane.top + pane.height && event.col >= pane.left && event.col < pane.left + pane.width);
		const pointIn = (name: PodaPaneName): PodaPoint | null => {
			const pane = layout.panes.find((candidate) => candidate.name === name);
			if (!pane) return null;
			const row = Math.max(0, Math.min(pane.height - 1, event.row - pane.top));
			return { row: Math.min(pane.first + row, Math.max(0, pane.rows.length - 1)), col: Math.max(0, Math.min(pane.width - 1, event.col - pane.left)) };
		};
		if (event.kind === "wheel-up" || event.kind === "wheel-down") {
			const up = event.kind === "wheel-up";
			if (this.chat.picker) {
				const count = Math.max(1, this.chat.picker.items.length);
				return this.host.setChat({ picker: { ...this.chat.picker, index: (this.chat.picker.index + (up ? -1 : 1) + count) % count } });
			}
			if (paneAt?.name === "side") return this.host.setChat({ inspector: { ...this.chat.inspector, scroll: Math.max(0, this.chat.inspector.scroll + (up ? -3 : 3)) } });
			if (this.chat.viewer) return this.host.setChat({ viewer: { ...this.chat.viewer, scroll: Math.max(0, this.chat.viewer.scroll + (up ? 3 : -3)) } });
			return this.scrollChat(up ? 3 : -3);
		}
		if (event.kind === "press" && event.button === 0) {
			const hit = layout.hits.find((candidate) => candidate.row === event.row && event.col >= candidate.col && event.col < candidate.col + candidate.width);
			this.dragging = null;
			if (this.chat.selection) this.host.setChat({ selection: null });
			if (hit) return this.click(hit.action);
			if (paneAt) this.dragging = { pane: paneAt.name, anchor: pointIn(paneAt.name)!, moved: false, rows: paneAt.rows.map((row) => row.text) };
			return;
		}
		if (event.kind === "drag" && this.dragging) {
			const pane = layout.panes.find((candidate) => candidate.name === this.dragging!.pane);
			if (!pane) return this.dropSelection();
			// Dragging past the edge of the conversation scrolls it, so that a long answer can be taken whole.
			if (pane.name === "chat" && event.row < pane.top) this.scrollChat(1);
			if (pane.name === "chat" && event.row >= pane.top + pane.height) this.scrollChat(-1);
			const focus = pointIn(pane.name)!;
			// The chosen rows changed under the mouse (the window was resized, a list was redrawn): the selection would no longer be what was chosen.
			if (!this.sameRows(pane, this.dragging.anchor.row, focus.row)) return this.dropSelection();
			this.dragging.moved = true;
			if (pane.name === "editor") {
				const range = editorSelectionFromPoints(pane, this.dragging.anchor, focus);
				return this.host.setChat({ selection: range });
			}
			return this.host.setChat({ selection: { pane: pane.name, anchor: this.dragging.anchor, focus } });
		}
		if (event.kind === "release" && this.dragging) {
			const { pane: name, moved, rows } = this.dragging;
			this.dragging = null;
			const selection = this.chat.selection;
			const pane = layout.panes.find((candidate) => candidate.name === name);
			if (!moved || !selection) return;
			if (!pane) return this.dropSelection();
			if (selection.pane === "editor" && this.chat.secretInput) {
				this.host.setChat({ selection: null });
				this.host.notify(SECRET_COPY_NOTICE);
				return;
			}
			if (name === "editor") {
				if (selection.pane !== "editor" || !this.sameEditorRows(pane, rows)) return this.dropSelection();
			} else if (selection.pane === "editor" || !this.sameRows(pane, selection.anchor.row, selection.focus.row, rows)) return this.dropSelection();
			const text = this.selectionContent(selection, layout);
			if (!text) return;
			void this.deps.info.copy(text).then((ok) => this.host.notify(ok ? `Copiado: ${Array.from(text).length} caracteres. Esc o cualquier tecla quita la selección.` : "No pude copiar al portapapeles."));
		}
	}

	/** The text of any selection: a slice of the editor, or the rows of another pane. */
	private selectionContent(selection: PodaSelection, layout: PodaLayout): string {
		if (selection.pane === "editor") {
			// While the text looks like a key, nothing of the editor leaves it, not even the count of characters.
			if (this.chat.secretInput) return "";
			const chars = Array.from(this.chat.editor.text);
			const start = Math.max(0, Math.min(selection.anchor, selection.focus, chars.length));
			const end = Math.max(0, Math.min(Math.max(selection.anchor, selection.focus), chars.length));
			return chars.slice(start, end).join("");
		}
		const pane = layout.panes.find((candidate) => candidate.name === selection.pane);
		return pane ? selectedText(pane, selection) : "";
	}

	private sameEditorRows(pane: { readonly rows: readonly { readonly text: string }[] }, before: readonly string[]): boolean {
		return pane.rows.length === before.length && pane.rows.every((row, index) => row.text === before[index]);
	}

	/** Ctrl+C on a selection: copies it again and lets it go. False when nothing is selected. */
	public copySelection(layout: PodaLayout): boolean {
		const selection = this.chat.selection;
		if (!selection) return false;
		const secret = selection.pane === "editor" && this.chat.secretInput;
		const text = this.selectionContent(selection, layout);
		this.host.setChat({ selection: null });
		if (secret) {
			this.host.notify(SECRET_COPY_NOTICE);
			return true;
		}
		if (!text) return true;
		void this.deps.info.copy(text).then((ok) => this.host.notify(ok ? `Copiado: ${Array.from(text).length} caracteres.` : "No pude copiar al portapapeles."));
		return true;
	}

	/** The rows between two points are the same as when the drag began: a line that changes elsewhere (a clock, a new answer below) does not count. */
	private sameRows(pane: { readonly rows: readonly { readonly text: string }[] }, from: number, to: number, before = this.dragging?.rows): boolean {
		if (!before) return false;
		for (let row = Math.min(from, to); row <= Math.max(from, to); row++) if (pane.rows[row]?.text !== before[row]) return false;
		return true;
	}

	private dropSelection(): void {
		this.dragging = null;
		this.host.setChat({ selection: null });
		this.host.notify("El contenido cambió mientras seleccionabas: vuelve a seleccionar.");
	}

	private click(action: PodaHitAction): void {
		switch (action.kind) {
			case "fold":
				return this.host.setChat({ inspector: { ...this.chat.inspector, ...(action.section === "fleet" ? { fleetOpen: !this.chat.inspector.fleetOpen, scroll: 0 } : { changesOpen: !this.chat.inspector.changesOpen }) } });
			case "calls": {
				const open = this.chat.openCalls ?? [];
				if (open.includes(action.key)) {
					const closed: Partial<PodaChatState> = { openCalls: open.filter((key) => key !== action.key) };
					if (this.callsAnchor === action.key) {
						this.callsAnchor = null;
						return this.host.setChat({ ...closed, scroll: 0, scrollBase: null });
					}
					return this.host.setChat(closed);
				}
				const opened: Partial<PodaChatState> = { openCalls: [...open, action.key] };
				if (typeof this.chat.scrollBase !== "number" && this.chat.scroll === 0) {
					const view = this.host.chatView?.() ?? null;
					if (view !== null) {
						this.callsAnchor = action.key;
						return this.host.setChat({ ...opened, scroll: 0, scrollBase: view.lines });
					}
				}
				return this.host.setChat(opened);
			}
			case "run": {
				const run = this.chat.runs.find((candidate) => candidate.runId === action.runId);
				return run ? this.openRun(run) : undefined;
			}
			case "agent":
				return void this.sendMessage(action.slot, "");
			case "change":
				this.openViewer(`diff · ${action.path}`, "Leyendo…");
				return void this.deps.info.diff(this.deps.workingDir, action.path).then((text) => this.openViewer(`diff · ${action.path}`, text), (err) => this.say("error", message(err)));
			case "picker": {
				const picker = this.chat.picker;
				if (!picker || !picker.items.some((item) => item.id === action.id)) return;
				return this.choose(picker, action.id);
			}
			case "menu": {
				const menu = this.chat.menu;
				const index = menu ? menu.items.findIndex((item) => item.value === action.value) : -1;
				if (!menu || index < 0) return;
				this.host.setChat({ menu: { ...menu, index } });
				return this.pressMenu("return");
			}
			case "chip":
				if (action.chip === "cli") return this.openPicker("cli");
				if (action.chip === "model") return this.openPicker("model");
				if (action.chip === "effort") return this.openPicker("effort");
				if (action.chip === "agent") return this.openPicker("fleet");
				return this.openPicker("runs");
			case "scroll_bottom":
				this.callsAnchor = null;
				return this.host.setChat({ scroll: 0, scrollBase: null });
		}
	}

	/** After an answer of the orchestrator: a line about the session and a guess of the next message. */
	private requestInsight(generation: number): void {
		const port = this.deps.insight;
		if (!port || !this.chat.insights) return;
		// A message that holds a registered key, or anything that looks like a secret, does not go to another model.
		// Only the last messages are read, and checked; the rest of the conversation is not scanned again after every answer.
		const history: { role: "user" | "assistant"; text: string }[] = [];
		for (let at = this.chat.entries.length - 1; at >= 0 && history.length < 6; at--) {
			const entry = this.chat.entries[at]!;
			if (entry.kind === "user" || entry.kind === "agent") history.unshift({ role: entry.kind === "user" ? "user" : "assistant", text: entry.text });
		}
		const safe = history.filter((message) => !this.deps.isSecret(message.text));
		if (safe.length === 0) return;
		this.insightCall?.cancel();
		const asked = ++this.insightAsked;
		const call = port.ask(safe);
		this.insightCall = call;
		const startedAt = Date.now();
		const parent = this.lastOrchestratorTurn?.parent ?? null;
		void call.done.then((insight) => {
			if (this.insightCall === call) this.insightCall = null;
			// One that was cut, or whose answer could not be read, spent something that nobody reported.
			this.recordAux("suggestion", parent, startedAt, { harness: "claude", model: "haiku", ok: insight !== null, account: insight?.account ?? null });
			if (!insight) return;
			if (insight.costUsd) this.host.setChat({ cost: this.chat.cost + insight.costUsd });
			// A newer answer, a conversation that was cleared, or suggestions turned off make this one old.
			if (asked !== this.insightAsked || generation !== this.generation || this.chat.pending || !this.chat.insights) return;
			if (!insight.recap && !insight.suggestion) return;
			this.host.setChat({ recap: insight.recap || this.chat.recap, suggestion: insight.suggestion || null });
		});
	}

	private pressViewer(name: string): void {
		const viewer = this.chat.viewer!;
		if (name === "escape") {
			this.stopConfirm = null;
			return this.host.setChat({ viewer: null });
		}
		if (name === "pageup" || name === "up") return this.host.setChat({ viewer: { ...viewer, scroll: viewer.scroll + (name === "up" ? 1 : 10) } });
		if (name === "pagedown" || name === "down") return this.host.setChat({ viewer: { ...viewer, scroll: Math.max(0, viewer.scroll - (name === "down" ? 1 : 10)) } });
		if (name === "end") return this.host.setChat({ viewer: { ...viewer, scroll: 0 } });
		if (name === "c" && viewer.runId) {
			if (this.stopConfirm !== viewer.runId) {
				this.stopConfirm = viewer.runId;
				return this.host.notify("Pulsa c otra vez para detener este agente.");
			}
			this.stopConfirm = null;
			this.stopOne({ runId: viewer.runId, slot: this.chat.runs.find((run) => run.runId === viewer.runId)?.slot ?? viewer.runId });
		}
	}

	/** The runs of this screen as they are now, or as they were last seen when they cannot be read. */
	private currentRuns(): PodaChatState["runs"] {
		try {
			return this.deps.info.runs(this.terminalId);
		} catch {
			return this.chat.runs;
		}
	}

	/** Stops one agent and says what became of it: stopped, already finished, or not confirmed. */
	private stopOne(run: { readonly runId: string; readonly slot: string }): void {
		const read = (): PodaChatState["runs"][number] | undefined => this.currentRuns().find((candidate) => candidate.runId === run.runId);
		const tell = (kind: "system" | "error", text: string): void => {
			this.say(kind, text);
			// The window of an agent covers the conversation.
			if (this.chat.viewer) this.host.notify(text);
		};
		const finished = (): void => tell("system", `${run.slot} ya había terminado: no detuve nada (${run.runId}).`);
		const before = read();
		if (before && !isWorking(before)) return finished();
		this.host.notify(`Deteniendo a ${run.slot}…`);
		void this.deps.info
			.stopRuns([run.runId], { byUser: true })
			.catch(() => [run.runId])
			.then((unresolved) => {
				this.poll(Date.now(), true);
				if (!unresolved.includes(run.runId)) return read()?.status === "completed" ? finished() : tell("system", `${run.slot} detenido (${run.runId}).`);
				const text = `No pude confirmar que se detuviera ${run.slot} (${run.runId}). Puede seguir gastando.`;
				if (!this.unresolvedRuns.has(run.runId)) this.unconfirmedStops.push(text);
				this.unresolvedRuns.add(run.runId);
				tell("error", text);
			});
	}

	/** /detener: the agent that was named, by its slot or the beginning of its run, or the only one that works. */
	private stopNamed(ref: string): void {
		const runs = this.currentRuns();
		const wanted = ref.trim().toLowerCase();
		const named = wanted ? runs.filter((run) => run.slot.toLowerCase() === wanted || run.runId.toLowerCase().startsWith(wanted)) : runs;
		const working = named.filter(isWorking);
		if (working.length === 1) return this.stopOne(working[0]!);
		if (working.length > 1) {
			this.host.setChat({ runs });
			return this.openPicker("stop");
		}
		if (!wanted) return this.host.notify("Ningún agente está trabajando ahora.");
		if (named.length > 0) return this.stopOne(named[0]!);
		this.say("error", `No encuentro a ${ref.trim()} entre los agentes de esta pantalla. /detener sin nombre muestra los que trabajan.`);
	}

	private openViewer(title: string, text: string, runId: string | null = null): void {
		this.host.setChat({ viewer: { title, lines: text.split("\n"), scroll: 0, runId }, picker: null, menu: null });
	}

	/** Pasted text arrives whole: its line breaks are spaces and it never sends the message. */
	public paste(text: string): void {
		if (this.chat.picker) return this.pressPicker(text, {});
		const selection = this.chat.selection;
		const editorSelection: PodaEditorRange | null = selection?.pane === "editor" ? { anchor: selection.anchor, focus: selection.focus } : null;
		if (selection && selection.pane !== "editor") this.host.setChat({ selection: null });
		this.historyAt = null;
		const edited = editPodaInput(this.chat.editor, {}, podaTypedText(text, {}), editorSelection);
		this.edit(edited, edited.selection ?? null);
	}

	private edit(editor: PodaChatState["editor"], range: PodaEditorRange | null = null): void {
		if (editor.text.length > MAX_INPUT_CHARS) return this.host.notify(`Demasiado largo: el máximo son ${MAX_INPUT_CHARS.toLocaleString("es")} caracteres. Pásalo en un archivo.`);
		// Closing the menu holds for that text only.
		if (this.dismissed !== editor.text) this.dismissed = null;
		// A key is hidden as soon as it is typed or pasted, in a message or in a command.
		const secretInput = editor.text.length > 0 && this.deps.isSecret(editor.text);
		const selection = range && range.anchor !== range.focus ? { pane: "editor" as const, anchor: range.anchor, focus: range.focus } : null;
		// Moving the cursor or selecting with Ctrl+A does not change the text: the menu and its chosen item stay.
		const menu = editor.text === this.chat.editor.text && this.chat.menu ? this.chat.menu : this.menuFor(editor.text);
		this.host.setChat({ editor, selection, menu, secretInput });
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
			return this.host.setChat({ editor: { text, cursor: text.length }, selection: null, menu: null });
		}
		this.host.setChat({ editor: EMPTY_PODA_EDITOR, selection: null, menu: null });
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
			this.host.setChat({ editor: EMPTY_PODA_EDITOR, selection: null, menu: null, secretInput: false });
			return this.say("error", "Eso parece contener una clave o un secreto: no lo envié ni lo guardé. Las claves se registran con /claves.");
		}
		if (parsed.kind === "message" && !this.deps.guardOk()) {
			this.host.setChat({ editor: EMPTY_PODA_EDITOR, selection: null, menu: null, secretInput: false });
			return this.say("error", "No puedo comprobar que el mensaje no contenga tu clave registrada, porque no pude leerla. Regístrala de nuevo con /claves.");
		}
		// A message that nobody can take now stays where it was written.
		if (parsed.kind === "message" && !this.sendMessage(parsed.agent, parsed.text)) return;
		this.history.push(raw);
		this.historyAt = null;
		this.dismissed = null;
		this.host.setChat({ editor: EMPTY_PODA_EDITOR, selection: null, menu: null, secretInput: false });
		if (parsed.kind === "command") this.runCommand(parsed.name, parsed.args);
	}

	// ── lists to choose from ────────────────────────────────────────────────

	private openPicker(kind: PodaPicker["kind"], keepIndex = false): void {
		// Only what changes the conversation waits: a model, an effort or an agent of the fleet holds from the next message or
		// delegation, as in Pi, and the one at work keeps what it started with.
		if (this.chat.pending && (kind === "cli" || kind === "sessions")) return this.host.notify("Espera a que termine lo que está en marcha.");
		const { orchestrator: o, clis, agents } = this.chat;
		let items: PodaPickerItem[];
		let title: string;
		let hint = "↑↓ mover   Enter elegir   Esc cerrar";
		let filterable = false;
		let index = 0;
		if (kind === "cli") {
			title = "Terminal del orquestador";
			const withInternals = new Set(["codex", "mcode", "commandcode", "antigravity"]);
			items = clis.map((cli) => ({
				id: cli.name,
				label: `${cli.available ? "●" : "○"} ${cli.name}`,
				detail: !cli.available
					? "no está instalada"
					: cli.clean
						? withInternals.has(cli.name)
							? "stock, con idu_do y herramientas internas"
							: "se abre limpia, con una sola herramienta"
						: PODA_CLI_REFUSALS[cli.name] ?? "PODA todavía no sabe dejarla limpia",
				tone: !cli.available ? "dim" : cli.clean ? "good" : "warn",
			}));
			index = Math.max(0, clis.findIndex((cli) => cli.name === o.cli));
		} else if (kind === "model") {
			title = `Modelo de ${o.cli}`;
			filterable = true;
			hint = "↑↓ mover   Enter elegir   escribe otro modelo y Enter   Esc cerrar";
			items = this.modelsOf(o.cli).slice(0, 400).map((model) => ({ id: model, label: model, detail: model === o.model ? "✓ actual" : "", tone: "good" }));
		} else if (kind === "effort") {
			title = `Esfuerzo de ${o.cli}`;
			items = podaEffortsFor(o.cli).map((effort) => ({ id: effort, label: effort, detail: effort === o.effort ? "✓ actual" : effort === "auto" ? "lo decide la CLI" : "", tone: "good" }));
			index = Math.max(0, items.findIndex((item) => item.id === o.effort));
		} else if (kind === "runs") {
			const runs = [...this.chat.runs].sort((a, b) => Number(isWorking(b)) - Number(isWorking(a)));
			if (runs.length === 0) return this.host.notify("Ningún agente ha trabajado desde que abriste PODA.");
			title = `Agentes · ${runs.filter(isWorking).length} trabajando de ${runs.length}`;
			hint = "↑↓ mover   Enter abrir su terminal   Esc cerrar";
			items = runs.map((run) => {
				const extra = isWorking(run) ? this.runAdvances.get(run.runId)?.text : this.runSummaries.get(run.runId);
				return {
					id: run.runId,
					label: `${isWorking(run) ? "●" : run.status === "completed" ? "✓" : "✗"} ${run.slot}`,
					detail: `${run.harness} · ${run.model} · ${run.status}${extra ? ` · ${extra}` : ""}`,
					tone: isWorking(run) ? "good" : run.status === "completed" ? "dim" : "warn",
				};
			});
		} else if (kind === "stop") {
			const runs = this.chat.runs.filter(isWorking);
			title = `Detener un agente · ${runs.length} trabajando`;
			hint = "↑↓ mover   Enter detenerlo   Esc cerrar";
			items = runs.map((run) => ({ id: run.runId, label: `● ${run.slot}`, detail: `${run.harness} · ${run.model} · ${run.runId}`, tone: "warn" }));
		} else if (kind === "changes") {
			if (this.chat.changes.length === 0) return this.host.notify("Sin archivos modificados en el proyecto.");
			title = `Archivos modificados · ${this.chat.changes.length}`;
			hint = "↑↓ mover   Enter ver el diff   Esc cerrar";
			items = this.chat.changes.map((change) => ({ id: change.path, label: `${change.status.padEnd(2)} ${change.path}`, detail: change.added === null ? "nuevo o binario" : `+${change.added} -${change.removed}`, tone: change.status.includes("?") ? "warn" : "plain" }));
		} else if (kind === "sessions") {
			let found: readonly { id: string; modifiedAt: string; title: string; bytes: number; origin: "sdk" | "cli" }[];
			try {
				// Claude keeps its sessions by folder; the others start in PODA's own folder, so PODA keeps their list.
				found = o.cli === "claude" ? this.deps.info.cliSessions(o.cli, this.deps.workingDir) : (this.deps.memory?.sessions(o.cli) ?? []);
			} catch (err) {
				return this.say("error", `No pude leer las sesiones de ${o.cli}: ${message(err)}`);
			}
			if (found.length === 0) return this.say("system", o.cli === "claude" ? "Claude no tiene sesiones guardadas para esta carpeta." : `${o.cli} todavía no tiene sesiones de PODA en esta carpeta: aparecen aquí desde su primera respuesta.`);
			title = `Sesiones de ${o.cli} en esta carpeta · ${found.length}`;
			hint = "↑↓ mover   Enter retomar esa sesión   Esc cerrar";
			this.lastSessions = found.map((session) => ({ id: session.id, origin: session.origin }));
			items = found.map((session) => ({ id: session.id, label: `${localStamp(session.modifiedAt)}  ${session.id.slice(0, 8)}`, detail: `${session.origin === "cli" ? "[en la CLI] " : ""}${session.title}`, tone: session.id === this.orchestratorSession ? "good" : "plain" }));
		} else if (kind === "tests") {
			let scripts: readonly { readonly name: string; readonly script: string }[];
			try {
				scripts = readPackageScripts(this.deps.workingDir);
			} catch (err) {
				return this.say("error", `No pude leer package.json: ${message(err)}`);
			}
			if (scripts.length === 0) return this.say("system", "package.json no tiene scripts que aprobar.");
			title = `Scripts de package.json · ${scripts.length}`;
			hint = "↑↓ mover   Enter aprobar para idu_do test   Esc cerrar";
			const approved = approvedScripts(this.deps.workingDir, undefined, scripts);
			items = scripts.slice(0, 100).map((entry) => {
				const isApproved = approved.has(entry.name);
				return { id: entry.name, label: entry.name, detail: `${isApproved ? "✓ aprobada · " : ""}${entry.script}`, tone: isApproved ? "good" : "plain" };
			});
		} else if (kind === "updates" || kind === "update") {
			const built = kind === "updates" ? this.updatesList() : this.updateActions();
			// An item that left the list (applied, or no longer pending) takes its actions with it: back to the list.
			if (!built) return kind === "update" ? this.openPicker("updates") : undefined;
			({ title, items, hint } = built);
			if (keepIndex && this.chat.picker?.kind === kind) index = Math.min(this.chat.picker.index, Math.max(0, items.length - 1));
		} else if (kind === "agent-model") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			title = this.nextHarness ? `Modelo de ${agent.slot} en ${this.nextHarness} · se cambian juntos` : `Modelo de ${agent.slot} (${agent.harness})`;
			filterable = true;
			items = this.agentModelItems(agent, "");
			hint = items.length === 0 ? "escribe el nombre del modelo y Enter   Esc volver" : "↑↓ mover   Enter elegir   escribe otro modelo y Enter   Esc volver";
			// The way to another CLI is on top, but the first Enter is still for a model.
			if (!this.nextHarness && items.length > 1) index = Math.max(1, items.findIndex((item) => item.detail === "✓ actual"));
		} else if (kind === "agent-actions") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			this.modelFromFleet = false;
			this.nextHarness = null;
			title = `Gestionar ${agent.slot} · ${agent.harness} · ${agent.model}`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "chat", label: `Escribirle a @${agent.slot}`, detail: "dirigir el próximo mensaje a este agente", tone: "plain" },
				{ id: "orch", label: "Usar como orquestador", detail: `${agent.harness} · ${agent.model}${agent.effort ? ` · ${agent.effort}` : ""}`, tone: "plain" },
				{ id: "model", label: "Cambiar modelo", detail: agent.model, tone: "good" },
				{ id: "effort", label: "Cambiar esfuerzo", detail: agent.effort ?? "default", tone: "plain" },
				{ id: "role", label: "Cambiar función (rol)", detail: agent.role, tone: "plain" },
				{ id: "harness", label: "Cambiar CLI / harness", detail: agent.harness, tone: "plain" },
				{ id: "permissions", label: "Cambiar permisos", detail: agent.canWrite ? "workspace (escribe)" : "read-only (solo lee)", tone: agent.canWrite ? "warn" : "plain" },
				{ id: "ping", label: "Probar agente (ping real)", detail: "ejecuta un turno corto para verificar compatibilidad", tone: "warn" },
				{ id: "back", label: "← Volver a la flota", detail: "", tone: "dim" },
			];
		} else if (kind === "agent-effort") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			title = `Esfuerzo de ${agent.slot}`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "default"].map((level) => ({
				id: level,
				label: level,
				detail: level === (agent.effort ?? "default") ? "✓ actual" : "",
				tone: level === (agent.effort ?? "default") ? "good" : "plain",
			}));
		} else if (kind === "agent-harness") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			this.nextHarness = null;
			title = `CLI / harness de ${agent.slot}`;
			hint = "↑↓ mover   Enter elegir, y luego su modelo   Esc volver";
			items = this.chat.clis.map((cli) => ({
				id: cli.name,
				label: cli.name,
				detail: [cli.name === agent.harness ? "✓ actual" : "", !cli.available ? "no instalada" : ""].filter(Boolean).join(" · "),
				tone: cli.name === agent.harness ? "good" : cli.available ? "plain" : "dim",
			}));
		} else if (kind === "agent-permissions") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			title = `Permisos de ${agent.slot}`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "read-only", label: "read-only", detail: `solo lectura${!agent.canWrite ? " · ✓ actual" : ""}`, tone: !agent.canWrite ? "good" : "plain" },
				{ id: "workspace", label: "workspace", detail: `puede editar archivos${agent.canWrite ? " · ✓ actual" : ""}`, tone: agent.canWrite ? "warn" : "plain" },
			];
		} else if (kind === "agent-role") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			title = `Función de ${agent.slot} · conserva sus permisos (${agent.canWrite ? "escribe" : "solo lee"})`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			const taken = Object.fromEntries(agents.map(({ slot, harness }) => [slot, { harness }]));
			items = Object.values(ROLE_SLOT_DEFAULTS).map(({ role, prefix, concept }) => {
				const current = roleOf(agent.slot) === prefix;
				return { id: role, label: role, detail: `${current ? "✓ actual" : `pasa a llamarse ${nextAvailableSlotName(role, taken)}`} · ${concept}`, tone: current ? "good" : "plain" };
			});
		} else if (kind === "fleet-list") {
			if (!this.deps.agents.fleets) return this.say("system", "Este PODA no expone la gestión de flotas.");
			const listed = this.deps.agents.fleets(this.deps.workingDir);
			title = `Flotas PODA · activa: ${listed.active} (${listed.source})`;
			hint = "↑↓ mover   Enter gestionar flota   Esc volver";
			items = [
				...listed.items.map((entry) => ({
					id: entry.name,
					label: `${entry.active ? "● " : "  "}${entry.name}`,
					detail: `${entry.count} agentes${entry.tier ? ` · nivel ${entry.tier}` : ""}${entry.active ? " · activa" : ""}`,
					tone: (entry.active ? "good" : "plain") as PodaPickerItem["tone"],
				})),
				{ id: "__unbind", label: "Desvincular flota de este proyecto", detail: "vuelve a usar la flota global activa", tone: "dim" },
				{ id: "__back", label: "← Volver a los agentes", detail: "", tone: "dim" },
			];
		} else if (kind === "fleet-actions") {
			const fleetName = this.editingFleet;
			if (!fleetName) return;
			title = `Flota "${fleetName}"`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "use", label: "Activar globalmente", detail: "usa esta flota por defecto en todos los proyectos", tone: "good" },
				{ id: "bind", label: "Vincular a este proyecto", detail: this.deps.workingDir, tone: "plain" },
				{ id: "tier", label: "Cambiar nivel de datos (tier)", detail: "critico / normal / libre / none", tone: "plain" },
				{ id: "back", label: "← Volver a las flotas", detail: "", tone: "dim" },
			];
		} else if (kind === "fleet-tier") {
			const fleetName = this.editingFleet;
			if (!fleetName) return;
			title = `Nivel de datos de "${fleetName}"`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "critico", label: "critico", detail: "solo modelos de pago (claves, login, pagos, seguridad)", tone: "warn" },
				{ id: "normal", label: "normal", detail: "pago + gratis sin entrenamiento (proyectos propios)", tone: "good" },
				{ id: "libre", label: "libre", detail: "cualquier modelo (solo repos públicos aislados)", tone: "plain" },
				{ id: "none", label: "none", detail: "quitar restricción de nivel", tone: "dim" },
			];
		} else {
			this.pickerRoot = "fleet";
			this.nextHarness = null;
			title = `Flota PODA · ${agents.length} agentes`;
			filterable = true;
			hint = "↑↓ mover   Enter abrir: escribirle, modelo, función…   escribe para buscar   Esc cerrar";
			items = this.fleetItems(agents, "");
			if (keepIndex) index = Math.max(0, items.findIndex((item) => item.id === this.editingSlot));
		}
		this.host.setChat({ picker: { kind, title, items, index, query: "", hint, filterable }, menu: null });
	}

	/** The slot/fleet being configured, and the one whose change is being saved. */
	private editingSlot: string | null = null;
	private editingFleet: string | null = null;
	/** Where the lists of agents and fleets were entered, and whether the models came straight from the fleet: Esc goes back the same way. */
	private pickerRoot: PodaPicker["kind"] = "fleet";
	private modelFromFleet = false;
	/** Another CLI chosen for the slot, until its model is chosen too: most models belong to one CLI, so either change alone would be refused. */
	private nextHarness: string | null = null;
	private changingModel: string | null = null;

	private configureSlot(slot: string | null, patch: { readonly model?: string; readonly effort?: string; readonly harness?: string; readonly permissions?: string; readonly role?: string }): void {
		const agent = this.chat.agents.find((candidate) => candidate.slot === slot);
		if (!agent) return;
		const run = this.deps.agents.configureAgent;
		if (!run) return this.host.notify("Este PODA no permite editar agentes desde aquí.");
		if (this.changingModel) return this.host.notify(`Espera: todavía estoy cambiando ${this.changingModel}.`);
		this.changingModel = agent.slot;
		const summary = [patch.harness && `CLI ${patch.harness}`, patch.model && `modelo ${patch.model}`, patch.effort && `esfuerzo ${patch.effort}`, patch.permissions && `permisos ${patch.permissions}`, patch.role && `función ${patch.role}`].filter(Boolean).join(", ");
		this.say("system", `Actualizando ${agent.slot} (${summary})…`);
		void run({ slot: agent.slot, workingDir: this.deps.workingDir, ...patch, seen: agent })
			.finally(() => void (this.changingModel = null))
			.then((result) => {
				if (!result.ok) return this.say("error", `No cambié ${agent.slot}: ${result.message}`);
				try {
					this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir) });
				} catch {
					// Will refresh on /recargar.
				}
				const renamed = result.slot && result.slot !== agent.slot ? result.slot : null;
				if (!renamed) return this.say("system", `${agent.slot} actualizado (${summary}). Vale desde su próxima delegación.`);
				if (this.chat.agent === agent.slot) this.host.setChat({ agent: renamed });
				const before = roleOf(agent.slot);
				const orphan = this.chat.agents.some(({ slot }) => roleOf(slot) === before) ? "" : ` Ya no queda ningún agente para @${before}.`;
				this.say("system", `${agent.slot} ahora es ${renamed} (${summary}), con los mismos permisos: ${agent.canWrite ? "escribe" : "solo lee"}.${orphan}`);
			})
			.catch((err) => this.say("error", `No cambié ${agent.slot}: ${message(err)}`));
	}

	private agentModelItems(agent: PodaAgentInfo, query: string): PodaPickerItem[] {
		const current = bare(agent.model);
		const moving = this.nextHarness;
		const has = (text: string) => text.toLowerCase().includes(query.toLowerCase());
		const models = this.modelsOf(moving ?? agent.harness);
		const items = models
			.filter(has)
			.slice(0, 400)
			.map((model): PodaPickerItem => ({ id: model, label: model, detail: model === current || model === agent.model ? (moving ? "el que usa ahora" : "✓ actual") : "", tone: "good" }));
		if (!moving) return query ? items : [{ id: "__harness", label: "Otra CLI o proveedor…", detail: `estos son los modelos de ${agent.harness}`, tone: "dim" }, ...items];
		// The same model through another CLI, where the rules know that it goes. These three only run their own maker's models.
		if (!["claude", "codex", "antigravity"].includes(moving) && agent.model.includes("/") && !models.includes(agent.model) && !models.includes(current) && has(agent.model)) {
			if (checkHarnessModelCompatibility(moving, parseModelSpec(agent.model), true, { homeDir: homedir() }).compatible) items.unshift({ id: agent.model, label: agent.model, detail: "el que usa ahora", tone: "good" });
		}
		return items;
	}

	/** Changes a slot of the fleet through idu-pi, as `idu-pi fleet set-agent` does: a run at work keeps the model it started with. */
	private setAgentModel(slot: string | null, model: string): void {
		const agent = this.chat.agents.find((candidate) => candidate.slot === slot);
		if (!agent) return;
		if (!this.deps.agents.setModel) return this.host.notify("Esta flota no se puede cambiar desde aquí: usa idu-pi fleet set-agent.");
		// One change at a time: two saves could end in the other order and leave the older choice.
		if (this.changingModel) return this.host.notify(`Espera: todavía estoy cambiando ${this.changingModel}.`);
		this.changingModel = agent.slot;
		this.say("system", `Cambiando ${agent.slot} a ${model}…`);
		void this.deps.agents
			.setModel({ slot: agent.slot, model, workingDir: this.deps.workingDir, previous: agent.model })
			.finally(() => void (this.changingModel = null))
			.then((result) => {
				if (!result.ok) return this.say("error", `No cambié ${agent.slot}: ${result.message}`);
				try {
					this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir) });
				} catch {
					// The list is read again with /recargar.
				}
				const working = this.chat.runs.some((run) => run.slot === agent.slot && isWorking(run));
				this.say("system", `${agent.slot} ahora usa ${model}. Vale desde su próxima delegación${working ? "; la que está en marcha sigue con el modelo con que empezó" : ""}.`);
			})
			.catch((err) => this.say("error", `No cambié ${agent.slot}: ${message(err)}`));
	}

	private fleetItems(agents: readonly PodaAgentInfo[], query: string): PodaPickerItem[] {
		const q = query.toLowerCase();
		const rows = agents
			.filter((agent) => [agent.slot, agent.harness, agent.model, agent.role].join(" ").toLowerCase().includes(q))
			.map((agent): PodaPickerItem => ({ id: agent.slot, label: agent.slot, detail: `${agent.harness} · ${agent.model}${agent.effort ? ` · ${agent.effort}` : ""} · ${agent.role} · ${agent.canWrite ? "escribe" : "solo lee"}`, tone: "plain" }));
		return q || !this.deps.agents.fleets ? rows : [...rows, { id: "__fleets", label: "Flotas…", detail: "activar otra flota o vincularla a este proyecto", tone: "dim" }];
	}

	private pressPicker(input: string | undefined, key: PodaConversationKey): void {
		const picker = this.chat.picker!;
		const name = key.name ?? "";
		if (name === "escape") {
			const parent = picker.kind === this.pickerRoot ? undefined : picker.kind === "agent-model" && this.nextHarness ? "agent-harness" : picker.kind === "agent-model" && this.modelFromFleet ? "fleet" : PICKER_PARENT[picker.kind];
			this.host.setChat({ picker: null });
			return parent ? this.openPicker(parent, true) : undefined;
		}
		if (name === "up" || name === "down") {
			const count = Math.max(1, picker.items.length);
			return this.host.setChat({ picker: { ...picker, index: (picker.index + (name === "up" ? -1 : 1) + count) % count } });
		}
		if (key.ctrl && name === "o" && picker.kind === "fleet") {
			if (this.chat.pending) return this.host.notify("Espera a que termine lo que está en marcha: cambiar de orquestador abre otra conversación.");
			const agent = this.chat.agents.find((candidate) => candidate.slot === picker.items[picker.index]?.id);
			return agent ? this.useAsOrchestrator(agent) : undefined;
		}
		if (key.ctrl && name === "e" && picker.kind === "fleet") {
			const slot = picker.items[picker.index]?.id;
			if (!slot) return;
			this.editingSlot = slot;
			this.modelFromFleet = true;
			return this.openPicker("agent-model");
		}
		if (key.ctrl && name === "g" && picker.kind === "fleet") {
			const slot = picker.items[picker.index]?.id;
			if (!slot) return;
			this.editingSlot = slot;
			return this.openPicker("agent-actions");
		}
		if (key.ctrl && name === "f" && picker.kind === "fleet") {
			return this.openPicker("fleet-list");
		}
		if (name === "return" || name === "enter") {
			const item = picker.items[picker.index];
			return this.choose(picker, item?.id ?? ((picker.kind === "model" || picker.kind === "agent-model") && picker.query.trim() ? picker.query.trim() : null));
		}
		if (!picker.filterable) return;
		const query = name === "backspace" ? Array.from(picker.query).slice(0, -1).join("") : picker.query + podaTypedText(input, key);
		// A key typed into a search box is not taken in.
		if (query === picker.query || query.length > 200 || this.deps.isSecret(query)) return;
		const editing = this.chat.agents.find((candidate) => candidate.slot === this.editingSlot);
		const items = picker.kind === "fleet" ? this.fleetItems(this.chat.agents, query) : picker.kind === "agent-model" && editing ? this.agentModelItems(editing, query) : this.modelsOf(this.chat.orchestrator.cli).filter((model) => model.toLowerCase().includes(query.toLowerCase())).slice(0, 400).map((model): PodaPickerItem => ({ id: model, label: model, detail: model === this.chat.orchestrator.model ? "✓ actual" : "", tone: "good" }));
		this.host.setChat({ picker: { ...picker, query, items, index: 0 } });
	}

	private choose(picker: PodaPicker, id: string | null): void {
		this.host.setChat({ picker: null });
		if (!id) return;
		const o = this.chat.orchestrator;
		if (picker.kind === "cli") {
			const cli = this.chat.clis.find((candidate) => candidate.name === id);
			if (!cli?.available) return this.host.notify(`${id} no está instalada en este equipo.`);
			this.newSession({ cli: id, profile: "principal", model: this.modelsOf(id)[0] ?? "auto", effort: "auto" });
		} else if (picker.kind === "model") {
			this.host.setChat({ orchestrator: { ...o, model: id, profile: "principal" }, contextLimit: null, contextModel: null });
			this.rememberOrchestrator();
			this.say("system", `Modelo: ${id}. Vale desde el siguiente mensaje; la sesión sigue.`);
		} else if (picker.kind === "effort") {
			this.host.setChat({ orchestrator: { ...o, effort: id } });
			this.rememberOrchestrator();
			this.say("system", `Esfuerzo: ${id}. Vale desde el siguiente mensaje.`);
		} else if (picker.kind === "runs") {
			const run = this.chat.runs.find((candidate) => candidate.runId === id);
			if (run) this.openRun(run);
		} else if (picker.kind === "stop") {
			const run = this.chat.runs.find((candidate) => candidate.runId === id);
			if (run) this.stopOne(run);
		} else if (picker.kind === "changes") {
			this.openViewer(`diff · ${id}`, "Leyendo…");
			void this.deps.info.diff(this.deps.workingDir, id).then((text) => this.openViewer(`diff · ${id}`, text), (err) => this.say("error", message(err)));
		} else if (picker.kind === "sessions") {
			this.resume(id);
		} else if (picker.kind === "agent-model") {
			if (id === "__harness") return this.openPicker("agent-harness");
			const harness = this.nextHarness;
			this.nextHarness = null;
			if (harness) this.configureSlot(this.editingSlot, { harness, model: id });
			else this.setAgentModel(this.editingSlot, id);
		} else if (picker.kind === "agent-actions") {
			const agent = this.chat.agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent || id === "back") return this.openPicker("fleet", true);
			if (id === "chat") return void this.sendMessage(agent.slot, "");
			if (id === "orch") return this.chat.pending ? this.host.notify("Espera a que termine lo que está en marcha.") : this.useAsOrchestrator(agent);
			if (id === "model") return this.openPicker("agent-model");
			if (id === "effort") return this.openPicker("agent-effort");
			if (id === "role") return this.openPicker("agent-role");
			if (id === "harness") return this.openPicker("agent-harness");
			if (id === "permissions") return this.openPicker("agent-permissions");
			if (id === "ping") {
				if (!this.deps.agents.pingModel) return this.host.notify("Este PODA no tiene ping disponible.");
				this.say("system", `Probando ${agent.slot} (${agent.harness} · ${agent.model})…`);
				void this.deps.agents
					.pingModel({ model: agent.model, harness: agent.harness, workingDir: this.deps.workingDir })
					.then((res) => this.say(res.ok ? "system" : "error", `Ping ${agent.slot}: ${res.message}`))
					.catch((err) => this.say("error", `Ping ${agent.slot}: ${message(err)}`));
			}
		} else if (picker.kind === "agent-effort") {
			this.configureSlot(this.editingSlot, { effort: id });
		} else if (picker.kind === "agent-harness") {
			if (this.chat.agents.find((candidate) => candidate.slot === this.editingSlot)?.harness === id) return this.host.notify(`${this.editingSlot} ya usa ${id}.`);
			if (!this.chat.clis.find((candidate) => candidate.name === id)?.available) return this.host.notify(`${id} no está instalada en este equipo.`);
			// Nothing is saved yet: the model of the other CLI is chosen first, and both go in one change.
			this.nextHarness = id;
			return this.openPicker("agent-model");
		} else if (picker.kind === "agent-permissions") {
			this.configureSlot(this.editingSlot, { permissions: id });
		} else if (picker.kind === "agent-role") {
			const slot = this.editingSlot ?? "";
			if (ROLE_SLOT_DEFAULTS[id]?.prefix === roleOf(slot)) return this.host.notify(`${slot} ya tiene esa función.`);
			// Its name changes too, and the run at work goes by the one it started with.
			if (this.chat.runs.some((run) => run.slot === slot && isWorking(run))) return this.host.notify(`${slot} está trabajando: cambia su función cuando termine.`);
			this.configureSlot(slot, { role: id });
		} else if (picker.kind === "fleet-list") {
			if (id === "__back") return this.openPicker("fleet");
			if (id === "__unbind") {
				if (!this.deps.agents.useFleet) return;
				void this.deps.agents.useFleet({ name: "", scope: "unbind", workingDir: this.deps.workingDir }).then((res) => {
					if (!res.ok) return this.say("error", res.message);
					try { this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir) }); } catch {}
					this.say("system", res.message || "Proyecto desvinculado de su flota.");
				});
				return;
			}
			this.editingFleet = id;
			return this.openPicker("fleet-actions");
		} else if (picker.kind === "fleet-actions") {
			const fleetName = this.editingFleet;
			if (!fleetName || id === "back") return this.openPicker("fleet-list");
			if (id === "tier") return this.openPicker("fleet-tier");
			if (!this.deps.agents.useFleet) return;
			const scope = id === "bind" ? "bind" : "global";
			void this.deps.agents.useFleet({ name: fleetName, scope, workingDir: this.deps.workingDir }).then((res) => {
				if (!res.ok) return this.say("error", res.message);
				try { this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir) }); } catch {}
				this.say("system", res.message || (scope === "bind" ? `Proyecto vinculado a "${fleetName}".` : `Flota global: "${fleetName}".`));
			});
		} else if (picker.kind === "fleet-tier") {
			const fleetName = this.editingFleet;
			if (!fleetName || !this.deps.agents.setFleetTier) return;
			const tier = id as "critico" | "normal" | "libre" | "none";
			void this.deps.agents.setFleetTier({ name: fleetName, tier, workingDir: this.deps.workingDir }).then((res) => {
				this.say(res.ok ? "system" : "error", res.message || `Nivel de "${fleetName}": ${tier}`);
			});
		} else if (picker.kind === "tests") {
			try {
				const script = approveTest(this.deps.workingDir, id);
				this.say("system", `Prueba aprobada: ${id} · ${script.slice(0, 120)}. idu_do puede ejecutarla con action test y run ${id}; si el script cambia habrá que aprobarla otra vez. Un script aprobado puede ejecutar código que el orquestador haya editado.`);
			} catch (err) {
				this.say("error", message(err));
			}
		} else if (picker.kind === "updates" || picker.kind === "update") {
			this.chooseUpdate(picker.kind, id);
		} else if (id === "__fleets") {
			this.openPicker("fleet-list");
		} else {
			// Writing to it is the first of its actions: Enter twice.
			this.editingSlot = id;
			this.openPicker("agent-actions");
		}
	}

	// ── updates ─────────────────────────────────────────────────────────────

	/** The item whose actions are open. */
	private updateTarget: string | null = null;

	/** Draws the list of updates again when something in it changed, keeping the place. */
	public refreshUpdates(): void {
		const kind = this.chat.picker?.kind;
		if (kind === "updates" || kind === "update") this.openPicker(kind, true);
	}

	private updatesList(): { title: string; items: PodaPickerItem[]; hint: string } | null {
		const updates = this.deps.updates;
		if (!updates) return null;
		const pending = updates.pending();
		const checked = updates.feed ? ago(Date.parse(updates.feed.checkedAt)) : null;
		const items: PodaPickerItem[] = [
			{ id: "__check", label: "↻ Buscar actualizaciones", detail: updates.checking ? "buscando…" : checked ? `revisado ${checked}` : "nunca revisado", tone: "plain" },
			{ id: "__auto", label: `${updates.auto ? "●" : "○"} Actualizar automáticamente (solo compatibles)`, detail: updates.auto ? "sí: cada una cuando nada la use" : "no: tú decides cada una", tone: updates.auto ? "good" : "dim" },
			...pending.map((item): PodaPickerItem => {
				const state = updates.state(item.id);
				const text = podaUpdateStateText(state) || (updates.queued(item.id) ? "en cola" : !planPodaUpdate(item) ? "a mano" : "");
				const capability =
					item.capability?.state === "not-operational"
						? `no operativa: ${item.capability.reason}`
						: item.capability?.state === "works"
							? "operativa"
							: item.capability
								? "sin comprobar"
								: "";
				return {
					id: item.id,
					label: `${item.name}  ${item.installed ?? "?"} → ${item.latest ?? "?"}`,
					detail: [item.status === "broken" ? "roto" : item.kind, capability, item.usedBy.length ? `lo usa: ${item.usedBy.join(", ")}` : "", text].filter(Boolean).join(" · "),
					tone:
						item.status === "broken" || item.capability?.state === "not-operational" || state?.kind === "failed"
							? "warn"
							: state?.kind === "applied" || (state?.kind === "verdict" && state.verdict === "compatible")
								? "good"
								: "plain",
				};
			}),
		];
		return { title: `Actualizaciones · ${pending.length} pendientes${updates.feed ? ` de ${updates.feed.tracked}` : ""}`, items, hint: "↑↓ mover   Enter elegir   Esc cerrar" };
	}

	private updateActions(): { title: string; items: PodaPickerItem[]; hint: string } | null {
		const item = this.updateTarget ? this.deps.updates?.item(this.updateTarget) : undefined;
		if (!this.deps.updates || !item) return null;
		const plan = planPodaUpdate(item);
		const queued = this.deps.updates.queued(item.id);
		const items: PodaPickerItem[] = [
			{ id: "notes", label: "Ver novedades", detail: item.notesUrl ?? "notas de la versión entre la instalada y la nueva", tone: "plain" },
			{ id: "preview", label: "Comprobar compatibilidad", detail: "idu-pi instala la nueva en una carpeta temporal y compara lo que le pasa a la CLI", tone: "plain" },
			plan
				? queued
					? { id: "cancel", label: "Quitar de la cola", detail: podaUpdateStateText(this.deps.updates.state(item.id)) || "en cola", tone: "warn" }
					: { id: "apply", label: "Aplicar", detail: `${(item.update ?? []).join(" ")} · si está en uso, espera a que lo cierres`, tone: "good" }
				: { id: "manual", label: "Se actualiza a mano", detail: item.notes.join(" · ") || "idu-pi no tiene un comando para esta", tone: "dim" },
			{ id: "back", label: "← Volver", detail: "", tone: "dim" },
		];
		const state = podaUpdateStateText(this.deps.updates.state(item.id));
		return { title: `${item.name}  ${item.installed ?? "?"} → ${item.latest ?? "?"}${state ? ` · ${state}` : ""}`, items, hint: "↑↓ mover   Enter elegir   Esc cerrar" };
	}

	private chooseUpdate(kind: "updates" | "update", id: string): void {
		const updates = this.deps.updates;
		if (!updates) return;
		if (kind === "updates") {
			if (id === "__check") {
				void updates.check();
				return this.openPicker("updates");
			}
			if (id === "__auto") {
				updates.setAuto(!updates.auto);
				return this.openPicker("updates");
			}
			this.updateTarget = id;
			return this.openPicker("update");
		}
		const target = this.updateTarget;
		const item = target ? updates.item(target) : undefined;
		if (id === "back" || !target || !item) return this.openPicker("updates");
		if (id === "notes") {
			this.openViewer(`novedades · ${item.name}`, "Leyendo…");
			return void updates.notes(target).then((text) => this.openViewer(`novedades · ${item.name} ${item.installed ?? "?"} → ${item.latest ?? "?"}`, text), (err) => this.say("error", message(err)));
		}
		if (id === "preview") {
			this.host.notify(`Comprobando ${item.name}… puede tardar: instala la nueva en una carpeta temporal.`);
			void updates.preview(target).then((state) => this.say(state.kind === "failed" ? "error" : "system", `${item.name} ${item.latest ?? ""}: ${podaUpdateStateText(state)}`));
			return this.openPicker("update");
		}
		if (id === "apply") {
			void updates.request(target).then((text) => this.say("system", text));
			return this.openPicker("update");
		}
		if (id === "cancel") {
			this.host.notify(updates.cancel(target) ? `${item.name} salió de la cola.` : `${item.name} ya no estaba en la cola.`);
			return this.openPicker("update");
		}
		return this.openPicker("update");
	}

	/** What the updates say by themselves: an install that ended, a check that found something new. */
	public announce(text: string, kind: "system" | "error"): void {
		this.say(kind, text);
	}

	private openRun(run: PodaChatState["runs"][number]): void {
		this.openViewer(`${run.slot} · ${run.harness} · ${run.model}`, "Leyendo…", run.runId);
		this.poll(Date.now(), true);
	}

	/** Takes up a session that the CLI kept: the next message goes on in it, and its last messages are shown. */
	private resume(id: string): void {
		const o = this.chat.orchestrator;
		let tail: readonly { role: "user" | "assistant"; text: string }[] = [];
		let context: number | null = null;
		let contextLimit: number | null = null;
		let contextModel: string | null = null;
		let cacheTokens: number | null = null;
		let costUsd: number | null = null;
		try {
			const remembered = this.deps.memory?.tail(o.cli, id) ?? [];
			// Claude's own transcript holds the whole messages; PODA's record may hold only the short version. Merge them
			// so the complete one wins and no message (especially the final answer) appears twice.
			tail = o.cli === "claude" ? mergeSessionTail(remembered, this.deps.info.sessionTail(o.cli, id, this.deps.workingDir)) : remembered;
			// What the session already holds is its context/cache/cost now, not zero: it is measured again at its next answer.
			const stats = this.deps.memory?.stats?.(o.cli, id);
			if (stats) {
				if (o.cli !== "claude") {
					context = stats.context;
					cacheTokens = stats.cacheTokens;
				}
				costUsd = stats.costUsd;
				contextLimit = typeof stats.contextLimit === "number" && Number.isFinite(stats.contextLimit) && stats.contextLimit > 0 ? stats.contextLimit : null;
				contextModel = typeof stats.modelId === "string" && stats.modelId.trim() ? stats.modelId.trim() : null;
			} else if (o.cli !== "claude") {
				context = this.deps.memory?.context?.(o.cli, id) ?? null;
			}
		} catch {
			// The session still resumes: only the preview is missing.
		}
		this.stopInsight();
		this.generation += 1;
		this.conversationEpoch += 1;
		this.orchestratorSession = id;
		this.callsAnchor = null;
		const at = now();
		this.host.setChat({
			entries: [
				this.welcome(o),
				{ kind: "system", who: "PODA", at, text: `Retomas la sesión ${id.slice(0, 8)} de ${o.cli}. Lo que sigue continúa en ella.${this.lastSessions.find((session) => session.id === id)?.origin === "cli" ? " Se abrió en la CLI con todo su contexto: su historial puede traer herramientas y datos que la sesión limpia no carga." : ""}` },
				...tail.map((message): PodaChatEntry => ({ kind: message.role === "user" ? "user" : "agent", who: message.role === "user" ? "Tú" : o.cli, at, text: message.text })),
			],
			fresh: false,
			context,
			contextLimit,
			contextModel,
			cacheTokens,
			...(costUsd !== null ? { cost: costUsd } : {}),
			agent: null,
			scroll: 0,
			scrollBase: null,
			openCalls: [],
			viewer: null,
			recap: null,
			suggestion: null,
		});
	}

	private cycleEffort(): void {
		// While the orchestrator works the change holds from the next message, as with /modelo.
		const efforts = podaEffortsFor(this.chat.orchestrator.cli);
		const next = efforts[(efforts.indexOf(this.chat.orchestrator.effort) + 1) % efforts.length]!;
		this.host.setChat({ orchestrator: { ...this.chat.orchestrator, effort: next } });
		this.rememberOrchestrator();
		this.host.notify(this.chat.pending ? `Esfuerzo: ${next}, desde el siguiente mensaje` : `Esfuerzo: ${next}`);
	}

	private useAsOrchestrator(agent: PodaAgentInfo): void {
		const cli = this.chat.clis.find((candidate) => candidate.name === agent.harness);
		this.host.setChat({ picker: null });
		this.newSession({ cli: agent.harness, profile: agent.slot, model: bare(agent.model), effort: agent.effort ?? "auto" });
		if (!cli?.clean) this.say("error", `Ojo: PODA todavía no abre «${agent.harness}» limpia, así que no podrá responder.`);
	}

	private stopInsight(): void {
		this.insightCall?.cancel();
		this.insightCall = null;
		this.insightAsked += 1;
	}

	private newSession(config: PodaChatState["orchestrator"]): void {
		// What waits was written to the conversation that ends here: it is not sent to the new one.
		const held = this.live?.outbox.withdraw() ?? [];
		this.stopInsight();
		this.generation += 1;
		this.conversationEpoch += 1;
		this.orchestratorSession = null;
		this.callsAnchor = null;
		// A new session starts from nothing: the conversation of the old one is cleared and the duck swims again.
		this.host.setChat({ orchestrator: config, context: null, contextLimit: null, contextModel: null, cacheTokens: null, agent: null, entries: [this.welcome(config)], fresh: true, splashAt: Date.now(), scroll: 0, scrollBase: null, openCalls: [], viewer: null, recap: null, suggestion: null, selection: null });
		this.rememberOrchestrator();
		const clean = this.chat.clis.find((cli) => cli.name === config.cli)?.clean === true;
		const withInternals = new Set(["codex", "mcode", "commandcode", "antigravity"]).has(config.cli);
		this.say("system", `Sesión nueva: ${config.cli} · ${config.profile === "principal" ? "" : `${config.profile} · `}${config.model} · esfuerzo ${config.effort}. ${!clean ? "PODA todavía no sabe dejar esta CLI limpia: no la abrirá." : withInternals ? "Stock: idu_do + herramientas internas propias." : "Limpia: una sola herramienta, idu_do."}`);
		this.giveBack(held);
	}

	// ── commands ────────────────────────────────────────────────────────────

	private runCommand(name: string, args = ""): void {
		const { chat } = this;
		switch (name) {
			case "sugerencias":
				if (!this.deps.insight) return this.say("system", "Este PODA no tiene con qué hacer el resumen y la sugerencia.");
				this.stopInsight();
				this.host.setChat({ insights: !chat.insights, ...(chat.insights ? { recap: null, suggestion: null } : {}) });
				return this.say("system", chat.insights ? "Resumen y sugerencia apagados." : "Resumen y sugerencia encendidos: tras cada respuesta, una llamada pequeña a haiku, sin guardar sesión.");
			case "trabajando":
				return this.openPicker("runs");
			case "ir": {
				if (!args) return this.openPicker("runs");
				const wanted = args.trim().toLowerCase();
				const run = chat.runs.find((candidate) => candidate.slot.toLowerCase() === wanted || candidate.runId.toLowerCase().startsWith(wanted));
				if (run) return this.openRun(run);
				return this.say("system", `${args} no ha trabajado desde que abriste PODA. Escríbele con @${args} y luego /ir ${args}.`);
			}
			case "detener":
				return this.stopNamed(args);
			case "resumen":
				return this.openPicker("sessions");
			case "cambios":
				return this.openPicker("changes");
			case "manos": {
				const arg = args.trim().toLowerCase();
				const on = "El orquestador edita y prueba por sí mismo lo pequeño, y delega lo demás. Las pruebas del proyecto que están en git corren sin pedir nada; cualquier otro script se aprueba con /pruebas. Un script aprobado puede ejecutar código que el orquestador haya editado.";
				if (arg === "si" || arg === "siempre" || arg === "no") {
					try {
						setManos(this.deps.workingDir, arg !== "no");
					} catch (err) {
						return this.say("error", `No pude guardar /manos ${arg}: ${message(err)}`);
					}
					return this.say("system", arg === "no" ? "Manos: apagado en esta carpeta. El orquestador solo lee y delega; /manos si lo enciende." : `Manos: encendido en esta carpeta. ${on}`);
				}
				if (arg) return this.say("error", "Uso: /manos, /manos si o /manos no.");
				return this.say("system", this.manosActive() ? `Manos: encendido. ${on} /manos no lo apaga en esta carpeta.` : "Manos: apagado en esta carpeta. El orquestador solo lee y delega; /manos si lo enciende.");
			}
			case "pruebas":
				return this.openPicker("tests");
			case "mochila": {
				const trimmed = args.trim();
				if (/^quitar(?:\s|$)/i.test(trimmed)) {
					const name = trimmed.slice("quitar".length).trim();
					if (!name) return this.say("error", "Uso: /mochila quitar <nombre>");
					const result = removeMochilaItem(name, { deleteFiles: true });
					if (!result.ok) {
						if (result.reason === "broken") return this.say("error", "No pude leer la mochila de PODA: el archivo está dañado y no lo sobrescribí.");
						if (result.reason === "invalid-name") return this.say("error", "Uso: /mochila quitar <nombre>");
						return this.say("system", `${name} no está en la mochila de PODA: tu configuración no se toca.`);
					}
					const itemName = result.item?.name ?? name;
					const folder = result.folder ?? "";
					return this.say(
						"system",
						result.folderDeleted
							? `Quitado ${itemName} de la mochila y borrada su carpeta (${folder}). Tu configuración no se ha tocado.`
							: `Quitado ${itemName} de la mochila. Su carpeta no se borró porque no está dentro de la mochila por ruta real (${folder}). Tu configuración no se ha tocado.`,
					);
				}
				if (trimmed) return this.say("error", "Uso: /mochila o /mochila quitar <nombre>.");
				return this.openViewer("mochila · lo que lleva idu_do", this.mochilaText());
			}
			case "ramas":
			case "issues":
			case "pr": {
				const titles = { ramas: "Ramas del proyecto", issues: "Issues abiertos en GitHub", pr: "Pull requests abiertos en GitHub" } as const;
				this.host.notify(name === "ramas" ? "Leyendo ramas…" : "Consultando GitHub…");
				return void this.deps.info.list(name, this.deps.workingDir).then((text) => this.openViewer(titles[name], text), (err) => this.say("error", message(err)));
			}
			case "copiar": {
				const last = [...chat.entries].reverse().find((entry) => entry.kind === "agent");
				if (!last) return this.host.notify("Todavía no hay una respuesta que copiar.");
				return void this.deps.info.copy(last.text).then((ok) => this.host.notify(ok ? "Respuesta copiada al portapapeles." : "No pude copiar al portapapeles."));
			}
			case "uso": {
				const working = chat.runs.filter(isWorking).length;
				const used = agentTokens([...this.spent.values()].map((tokens) => ({ tokens })));
				return this.say(
					"system",
					[
						`Sesión de ${chat.orchestrator.cli}: ${this.orchestratorSession ?? "nueva (tendrá número desde su primera respuesta)"} · PODA ${this.terminalId}`,
						`Contexto del orquestador: ${chat.context === null ? "sin medir todavía" : `${chat.context} tokens`}`,
						`Costo que reportaron las CLIs: $${chat.cost.toFixed(4)} (equivalente de API si es suscripción, no lo que cobró tu plan)`,
						`Agentes: ${chat.runs.length} desde que abriste PODA, ${working} trabajando${used ? ` · gastaron ${used}` : ""}`,
					].join("\n"),
				);
			}
			case "limite": {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				if (parts.length === 0) {
					return void quotaLimitsReport({ workingDir: this.deps.workingDir, agents: this.chat.agents, orchestratorAccount: accountOfOrchestrator(chat.orchestrator.cli, chat.orchestrator.model), ...(this.deps.limits ? { deps: this.deps.limits } : {}) }).then(
						(report) => this.say("system", report),
						(err) => this.say("error", message(err)),
					);
				}
				if (parts.length !== 2) return this.say("error", "Uso: /limite, /limite <cuenta> <porcentaje> o /limite <cuenta> no");
				const account = limitAccountOf(parts[0]!);
				if (!account) return this.say("error", `Cuenta desconocida: ${parts[0]}. Cuentas: ${QUOTA_ACCOUNTS.join(", ")}.`);
				const value = parts[1]!.toLowerCase();
				const path = limitsPathFor(this.deps.limits);
				if (value === "no") return this.say("system", updateQuotaLimit(account, null, path).message);
				const percent = Number(value);
				return this.say("system", updateQuotaLimit(account, percent, path).message);
			}
			case "recargar": {
				try {
					this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir), clis: this.deps.orchestrator.clis() });
				} catch (err) {
					return this.say("error", `No pude recargar: ${message(err)}`);
				}
				this.poll(Date.now(), true);
				return this.say("system", `Recargado: ${this.chat.agents.length} agentes, ${this.chat.clis.filter((cli) => cli.available).length}/${this.chat.clis.length} CLIs.`);
			}
			case "terminal":
				return this.openPicker("cli");
			case "modelo":
				return this.openPicker("model");
			case "esfuerzo":
				return this.openPicker("effort");
			case "agentes":
			case "agente":
				return this.openPicker("fleet");
			case "flotas":
				this.pickerRoot = "fleet-list";
				return this.openPicker("fleet-list");
			case "principal":
				this.host.setChat({ agent: null });
				return this.say("system", `Vuelves a hablar con el orquestador (${chat.orchestrator.cli}).`);
			case "capsula": {
				const o = chat.orchestrator;
				const clean = chat.clis.find((cli) => cli.name === o.cli)?.clean === true;
				const withInternals = new Set(["codex", "mcode", "commandcode", "antigravity"]).has(o.cli);
				return this.say("system", [
					`${o.cli} / ${o.profile} / ${o.model} / esfuerzo ${o.effort}`,
					!clean
						? "PODA todavía no sabe dejar esta CLI limpia, así que no la abre."
						: withInternals
							? "Perfil stock · idu_do + herramientas internas propias · 0 MCP externos · 0 skills · 0 plugins · sin memoria inicial."
							: "Perfil stock · única herramienta idu_do · 0 MCP externos · 0 skills · 0 plugins · sin memoria inicial · sin acceso a archivos ni terminal.",
				].join("\n"));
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
			case "aprendizaje":
			case "aprendido": {
				const history = (this.deps.learning ?? readPodaDelegations)();
				const advice = adviceSummary(history, Date.now());
				const days = podaHistoryDays();
				const short = days !== null && days < LATELY_DAYS ? `\n\nAviso: el historial creció y solo se leen sus últimos ${Math.floor(days)} días, no ${LATELY_DAYS}. Las cifras de arriba son de esos días.` : "";
				return this.say("system", `${learningSummary(history, Date.now(), (this.deps.armario ?? readArmario)())}${advice ? `\n\n${advice}` : ""}${short}`);
			}
			case "mensajes": {
				const which = args.trim().toLowerCase();
				if (which && which !== "directo" && which !== "normal") return this.say("system", "Uso: /mensajes, /mensajes directo o /mensajes normal.");
				try {
					if (which) saveClaudeLiveMessagesPreference(which === "directo");
				} catch (err) {
					return this.say("error", `No pude guardar la preferencia: ${message(err)}`);
				}
				const on = claudeLiveMessagesEnabled();
				const forced = which !== "" && on !== (which === "directo") ? ` La variable ${PODA_LIVE_MESSAGES_ENV} manda sobre lo que elijas aquí.` : "";
				const failed = on && claudeNativeFallbackActive() ? " Falló en esta sesión de PODA, así que hasta reiniciarla se usa el normal." : "";
				return this.say("system", `${on ? "Canal directo: con Claude Code, lo que escribas a mitad de turno le llega por su propia entrada, sin esperar a una herramienta." : "Canal normal: lo que escribas a mitad de turno llega con el siguiente resultado de idu_do."}${which ? " Vale desde el próximo turno." : " Cambiar: /mensajes directo o /mensajes normal."}${forced}${failed}`);
			}
			case "resultados": {
				const history = (this.deps.learning ?? readPodaDelegations)();
				const which = args.trim();
				if (/^versiones$/i.test(which)) return this.say("system", turnComparison(history));
				if (which) return this.say("system", (/^\d{1,2}$/.test(which) ? taskDetail(history, Number(which)) : null) ?? "Uso: /resultados, /resultados <número> con una de las tareas que lista, o /resultados versiones.");
				return this.say("system", `${resultsSummary(history, (this.deps.armario ?? readArmario)(), Date.now())}\n${tasksSummary(history, Date.now())}`);
			}
			case "misiones":
				return this.host.openMissions();
			case "claves":
				return this.host.openKeys();
			case "actualizaciones":
			case "actualizacion":
			case "actualizar":
			case "update":
			case "updates":
				if (!this.deps.updates) return this.say("system", "Este PODA no tiene con qué buscar actualizaciones.");
				return this.openPicker("updates");
			case "salir":
				return this.host.quit();
			case "ayuda":
				return this.say("system", [...PODA_COMMANDS.map(([command, detail]) => `${command.padEnd(11)} ${detail}`), "", "Mientras el orquestador trabaja puedes escribirle: recibe tu mensaje en su próximo paso, o al terminar el turno.", "Enter enviar · ↑↓ mensajes anteriores · Alt+T terminal · Alt+M modelo · Shift+Tab esfuerzo · RePág/AvPág desplazar · Fin ir al final · Ctrl+C copiar lo seleccionado o cancelar · /salir cerrar"].join("\n"));
			default:
				return this.say("error", `No existe /${name}. Escribe / para ver los comandos.`);
		}
	}

	/** The text of /mochila, read from the port, the armario record and the store. */
	private mochilaText(): string {
		const offers: Record<string, readonly string[]> = {};
		const harnesses = [...new Set([...PODA_CLIS, ...this.chat.agents.map((agent) => agent.harness)])];
		if (this.deps.agents.offer) {
			for (const harness of harnesses) {
				try {
					const names = this.deps.agents.offer(harness);
					if (names.length > 0) offers[harness] = names;
				} catch {
					// An unreadable offer for one CLI does not hide the rest.
				}
			}
		}
		let skills: readonly string[] = [];
		try {
			skills = this.deps.agents.skills?.(this.deps.workingDir) ?? [];
		} catch {
			skills = [];
		}
		let armario: readonly ArmarioRecord[] = [];
		try {
			armario = (this.deps.armario ?? readArmario)();
		} catch {
			armario = [];
		}
		let instructions: string[] = [];
		try {
			instructions = listArmarioInstructions(this.deps.workingDir);
		} catch {
			instructions = [];
		}
		let items: ReturnType<typeof readMochila> = [];
		try {
			items = readMochila(getIduHome());
		} catch {
			items = [];
		}
		return mochilaSummary({ offers, items, skills, armario, instructions });
	}

	// ── messages ────────────────────────────────────────────────────────────

	/** False when the message was not taken, so that it is not lost. */
	private sendMessage(ref: string | null, text: string): boolean {
		const { chat } = this;
		let target = chat.agent;
		if (ref) {
			const found = resolvePodaAgent(ref, chat.agents);
			if ("error" in found) {
				this.say("error", found.error);
				return chat.pending === null;
			}
			target = found.agent.slot;
			if (target !== chat.agent) {
				this.host.setChat({ agent: target });
				this.say("system", `Hablas con @${target}: ${found.agent.harness} · ${found.agent.model}${found.agent.effort ? ` · ${found.agent.effort}` : ""}, ${found.agent.canWrite ? "puede escribir en tu carpeta" : "solo lee"}. /principal vuelve al orquestador.`);
			}
		}
		if (!text) return true;
		const { live } = this;
		if (chat.pending && (target || !live)) {
			this.host.notify(`${chat.pending.slot} sigue trabajando. Espera su respuesta o pulsa Ctrl+C.`);
			return false;
		}
		if (this.deps.isSecret(text)) {
			this.say("error", "Ese mensaje parece contener una clave o un secreto, así que no lo envié. Las claves se registran con /claves.");
			return true;
		}
		this.typedUserTexts.push(text);
		const critico = detectDataFloor({ task: text }).tier === "critico";
		let held: PodaChatEntry["held"];
		if (chat.pending && live) {
			// Written after Ctrl+C, it belongs to no turn: the one that ends would not read it, and nothing is sent by itself after a cancel.
			const id = live.turnId === this.cancelledTurn ? null : live.outbox.add(text, critico);
			if (id === null) {
				this.host.notify(live.turnId === this.cancelledTurn ? "Espera: el turno se está deteniendo." : "No cabe: es muy largo o ya hay demasiado pendiente de entrega. Espera a que el orquestador lo reciba.");
				return false;
			}
			held = { id, state: "pending" };
			if (live.native && live.call?.deliver && live.outbox.written(id)) {
				const uuid = live.outbox.uuidOf(id);
				if (uuid && live.call.deliver(text, uuid)) live.outbox.markSent(id);
			}
		}
		// Anything the user says that asks for paid models only holds for what the orchestrator delegates afterwards, whoever it was said to.
		if (critico) this.dataFloor = "critico";
		this.say("user", text, "Tú", held);
		this.insightCall?.cancel();
		this.insightAsked += 1;
		this.host.setChat({ suggestion: null });
		if (held) return true;
		if (target) this.askSpecialist(target, text);
		else this.askOrchestrator(text);
		return true;
	}

	/** Shows what became of messages that were written during a turn. */
	private markHeld(messages: readonly PodaHeldMessage[], state: PodaHeldState): void {
		if (messages.length === 0) return;
		const ids = new Set(messages.map(({ id }) => id));
		const kept: PodaChatEntry[] = [];
		const moved: PodaChatEntry[] = [];
		for (const entry of this.chat.entries) {
			if (!entry.held || !ids.has(entry.held.id)) {
				kept.push(entry);
				continue;
			}
			const updated = { ...entry, held: { ...entry.held, state } };
			if (entry.held.state === "pending" && state !== "pending") moved.push(updated);
			else kept.push(updated);
		}
		this.host.setChat({ entries: [...kept, ...moved] });
	}

	/** Messages that will not be sent by themselves: back to the editor, unless the user is writing there. They are in the history either way. */
	private giveBack(messages: readonly PodaHeldMessage[]): void {
		if (messages.length === 0) return;
		this.markHeld(messages, "returned");
		const what = messages.length === 1 ? "Tu mensaje pendiente no se envió" : `Tus ${messages.length} mensajes pendientes no se enviaron`;
		if (this.chat.editor.text !== "") return this.say("system", `${what}: ${messages.length === 1 ? "lo tienes" : "los tienes"} con ↑, después de lo que estás escribiendo.`);
		const text = messages.map((held) => held.text).join(" ");
		this.edit({ text, cursor: Array.from(text).length });
		this.say("system", `${what}: ${messages.length === 1 ? "está" : "están"} de nuevo en el editor.`);
	}

	/** `idu_do` took these and nothing says that the orchestrator read them. Sent again they could arrive twice, so the user decides. */
	private tellUnconfirmed(messages: readonly PodaHeldMessage[]): void {
		if (messages.length === 0) return;
		this.markHeld(messages, "unconfirmed");
		// Quoted, because its entry is gone when the conversation started again.
		const quoted = messages.map(({ text }) => `«${text.length > 80 ? `${text.slice(0, 79)}…` : text}»`).join(", ");
		this.say("system", `⚠ Entrega sin confirmar: no sé si el orquestador llegó a leer ${quoted}. No ${messages.length === 1 ? "lo" : "los"} reenvío para no repetir: con ↑ ${messages.length === 1 ? "lo recuperas" : "los recuperas"} si hace falta.`);
	}

	/** The turn ended without delivering these: they go now, together and in order, checked again as any message is. */
	private sendHeld(messages: readonly PodaHeldMessage[]): void {
		const safe = this.deps.guardOk() ? messages.filter(({ text }) => !this.deps.isSecret(text)) : [];
		const refused = messages.filter((held) => !safe.includes(held));
		if (refused.length > 0) {
			this.markHeld(refused, "returned");
			this.say("error", "No envié lo que quedaba pendiente: parece contener una clave, o no puedo comprobar que no la contenga. Las claves se registran con /claves.");
		}
		if (safe.length === 0) return;
		this.markHeld(safe, "sent");
		this.askOrchestrator(safe.map(({ text }) => text).join("\n\n"));
	}

	/** Progress lines of the final assistant text are dropped: the answer comes once, in the reply. */
	private withoutFinalTextProgress(entries: readonly PodaChatEntry[], text: string, turnId: string | null): PodaChatEntry[] {
		const final = text.replace(/\s+/g, " ").trim();
		if (!final) return [...entries];
		const out: PodaChatEntry[] = [];
		for (const entry of entries) {
			if (entry.kind !== "tool" || (turnId !== null && entry.turnId !== turnId)) {
				out.push(entry);
				continue;
			}
			const lines = entry.text.split("\n");
			const kept = lines.filter((line) => {
				if (!line.startsWith("· dice: ")) return true;
				const shown = line.slice("· dice: ".length).replace(/…$/, "").trim();
				if (!shown) return false;
				return !(final === shown || final.startsWith(shown) || shown.startsWith(final));
			});
			if (kept.length === lines.length) out.push(entry);
			else if (kept.length > 0) out.push({ ...entry, text: kept.join("\n") });
		}
		return out;
	}

	private finish(who: string, ok: boolean, text: string, notes: readonly string[], footer: string, generation: number, turnId: string | null = null): void {
		// The conversation that asked was cleared: its answer is not shown in the new one.
		if (generation !== this.generation) return this.host.setChat({ pending: null, progress: null });
		const at = now();
		const added: PodaChatEntry[] = [
			...notes.map((note): PodaChatEntry => ({ kind: "system", who: "idu-pi", at, text: note })),
			{ kind: ok ? "agent" : "error", who, at, text: text || "(sin respuesta)" },
			...(ok ? [{ kind: "system", who: "", at, text: footer } as PodaChatEntry] : []),
		];
		this.host.setChat({ entries: [...this.withoutFinalTextProgress(this.chat.entries, text, turnId), ...added], pending: null, progress: null });
	}

	/**
	 * When the message says the last turn of the orchestrator went wrong, the record keeps that: it counts against the agent
	 * whose work it was, when that is clear, also if that agent's record is written later. Only said, never acted on. Never
	 * throws.
	 */
	private noteCorrection(text: string): void {
		const last = this.lastOrchestratorTurn;
		const ledger = this.deps.delegations;
		if (!last || !ledger || last.epoch !== this.conversationEpoch || !isCorrection(text)) return;
		try {
			ledger.record({ v: 1, at: new Date().toISOString(), kind: "correction", parent: last.parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: ["corrected"] });
			const history = this.deps.learning?.() ?? ledger.history?.() ?? readPodaDelegations();
			// A turn where no agent worked, as far as the record says now, blames nobody: nothing is said.
			if (!history.some((record) => record.kind === "run" && record.parent === last.parent && outcomeOf(record) !== "not_started")) return;
			const run = correctedRun(history, last.parent);
			this.say("system", run ? `PODA anotó tu corrección: cuenta contra ${run.ranSlot ?? run.slot}.` : "PODA anotó tu corrección. En ese turno trabajaron varios agentes, así que no cuenta contra ninguno.");
		} catch {
			// A correction not learned is better than a message not sent.
		}
	}

	/** Last quota reading PODA already made for the orchestrator's account; never asks the network. */
	private quotaReading(account: string | null): PodaQuotaReading | null {
		if (!account) return null;
		try {
			return this.deps.info.quotaReading?.(account) ?? null;
		} catch {
			return null;
		}
	}

	private freshQuotaAt(account: string | null, atMs: number): PodaQuotaReading | null {
		const reading = this.quotaReading(account);
		return reading && freshQuotaReading(reading, atMs) ? reading : null;
	}

	/** What a model spent outside of the orchestrator and its agents. Nothing is learned from it. A failed write is only a record lost. */
	private recordAux(
		aux: "suggestion" | "specialist",
		parent: string | null,
		startedAt: number,
		ran: { readonly harness: string; readonly model: string; readonly ok: boolean; readonly account: TokenAccount | null; readonly source?: PodaSpendSource | null; readonly reply?: Awaited<PodaAgentCall["done"]> },
	): void {
		try {
			const { reply } = ran;
			const source = ran.source ?? spendSource({ harness: ran.harness, model: ran.model });
			this.deps.delegations?.record({
				v: 1,
				at: new Date().toISOString(),
				kind: "aux",
				aux,
				parent,
				asked: "",
				slot: reply?.slot ?? null,
				words: [],
				needHash: "",
				files: 0,
				labels: [],
				harness: ran.harness,
				model: ran.model,
				ok: ran.ok,
				startedAt: new Date(startedAt).toISOString(),
				durationMs: Math.max(0, Date.now() - startedAt),
				...(ran.account ? { accounting: ran.account } : {}),
				...(source ? { source } : {}),
				...(reply ? { runId: reply.runId ?? null, ...(reply.ranSlot ? { ranSlot: reply.ranSlot } : {}), ...(reply.outcome ? { outcome: reply.outcome } : {}), ...(reply.unreported !== undefined ? { unreported: reply.unreported } : {}) } : {}),
			});
		} catch {
			// A record lost is better than an answer lost.
		}
	}

	/** Whether PODA may ask an account for its quota here: unit tests only do it with a reader of their own. */
	private get readsQuota(): boolean {
		return !process.env.NODE_TEST_CONTEXT || this.deps.limits?.readQuota !== undefined || this.deps.limits?.readProvider !== undefined;
	}

	/**
	 * What the orchestrator's account has left, over free HTTPS and without anybody waiting for it. Null for one that only
	 * answers through a model.
	 */
	private askQuota(source: PodaSpendSource | null): Promise<PodaAccountReading | null> | null {
		if (!this.deps.delegations || !source || !this.readsQuota || !freeToRead(source.group)) return null;
		return within(readSpendQuota(source.group, this.deps.limits), QUOTA_LIST_TIMEOUT_MS).then((read) => read ?? null, () => null);
	}

	/**
	 * Records the turn once its last quota reading is there, at once when there is nobody to ask. Closing PODA or sending another
	 * message writes it as it is, so that no turn is lost for a reading.
	 */
	private closeTurn(params: Omit<Parameters<PodaConversation["recordTurn"]>[0], "asked">): void {
		const write = (asked: PodaAccountReading | null): void => {
			if (this.flushTurn !== flush) return;
			this.flushTurn = null;
			this.recordTurn({ ...params, asked });
		};
		const flush = (): void => write(null);
		this.flushTurn?.();
		this.flushTurn = flush;
		const asking = this.askQuota(params.source);
		if (asking) void asking.then(write);
		else flush();
	}

	/** One `turn` record per finished orchestrator turn, whatever its end. A failed write never breaks the turn. */
	private recordTurn(params: {
		readonly parent: string;
		readonly task: string;
		readonly link: PodaDelegationRecord["link"];
		readonly source: PodaSpendSource | null;
		/** Asked as the turn started and as it ended, when there was no recent reading. */
		readonly askedBefore: () => PodaAccountReading | null;
		readonly asked: PodaAccountReading | null;
		readonly endedAt: number;
		readonly config: PodaChatState["orchestrator"];
		readonly reply: PodaOrchestratorReply;
		readonly session: PodaSessionTotal | null;
		readonly resumed: boolean;
		readonly before: PodaQuotaReading | null;
		readonly cancelled: boolean;
		readonly startedAt: number;
		readonly build: PodaTurnBuild;
		readonly messages: NonNullable<PodaTurnRecord["messages"]>;
	}): void {
		const ledger = this.deps.delegations;
		if (!ledger) return;
		try {
			const account = accountOfOrchestrator(params.config.cli, params.config.model);
			const { endedAt } = params;
			const before = params.before ?? params.askedBefore()?.reading ?? null;
			// Only a reading from after the end closes the turn; the last one that PODA happened to have may leave out its final part.
			const asked = params.asked?.reading && Date.parse(params.asked.reading.at) >= endedAt ? params.asked.reading : null;
			const last = asked ? null : this.quotaReading(account);
			const lastAt = last ? Date.parse(last.at) : Number.NaN;
			const after = asked ?? (last && freshQuotaReading(last, Date.now()) && lastAt >= params.startedAt && (before === null || lastAt > Date.parse(before.at)) ? last : null);
			const usage = params.reply.turnUsage ?? null;
			const quota = before || after ? { before, after } : null;
			const billing = params.asked?.billing ?? params.askedBefore()?.billing ?? null;
			const source = params.source && billing ? { ...params.source, billing } : params.source;
			const reportedMs = params.reply.durationMs;
			const wallMs = typeof reportedMs === "number" && Number.isFinite(reportedMs) && reportedMs > 0 ? reportedMs : Math.max(0, endedAt - params.startedAt);
			const turn: PodaTurnRecord = {
				cli: params.config.cli,
				model: params.config.model,
				effort: params.config.effort,
				ok: params.reply.ok === true,
				cancelled: params.cancelled,
				violation: params.reply.violation === true,
				resumed: usage?.resumed ?? params.resumed,
				wallMs,
				usage,
				quota,
				...(params.session ? { session: params.session } : {}),
				build: { ...params.build, ...(params.reply.cliVersion ? { cli: params.reply.cliVersion } : {}) },
				...(params.messages.delivered + params.messages.unconfirmed + params.messages.returned > 0 ? { messages: params.messages } : {}),
			};
			ledger.record({ v: 1, at: new Date().toISOString(), kind: "turn", parent: params.parent, task: params.task, ...(params.link ? { link: params.link } : {}), ...(source ? { source } : {}), asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], turn });
		} catch {
			// A record lost is better than a turn lost.
		}
	}

	/** What a session had spent before this turn. The record knows it also after PODA restarts, or when another screen went on with it. */
	private totalBefore(session: string): PodaSessionTotal | null {
		const id = sessionKey(session);
		const seen = this.sessionTotal?.id === id ? this.sessionTotal : null;
		try {
			const history = this.deps.delegations?.history?.() ?? [];
			for (let index = history.length - 1; index >= 0; index--) {
				const { at, turn } = history[index]!;
				// An older one than this screen saw is of a turn whose record could not be written.
				if (turn?.session?.id === id) return seen && this.sessionTotalAt > Date.parse(at) ? seen : turn.session;
			}
		} catch {
			// Then only what this screen saw.
		}
		return seen;
	}

	/**
	 * Codex says in each answer the tokens of the whole conversation, and Claude its cost: what a turn spent is the difference with the
	 * answer before. Without that one, or when the two do not fit together, it stays unknown and nothing is made up.
	 */
	private ownFigures<Reply extends Pick<PodaOrchestratorReply, "sessionId" | "tokens" | "turnUsage">>(cli: string, reply: Reply, resumedFrom: string | null): Reply {
		const whole = reply.turnUsage;
		// A CLI that went on in another session may have started its counter again: nothing says that the one before is in it.
		const earlier = resumedFrom === null || (reply.sessionId && reply.sessionId !== resumedFrom) ? null : this.totalBefore(resumedFrom);
		const account = COUNTS_WHOLE_SESSION.has(cli) ? (whole?.account ?? null) : null;
		const session = reply.sessionId ?? resumedFrom;
		this.sessionTotalAt = Date.now();
		this.sessionTotal = !session
			? null
			: {
					id: sessionKey(session),
					// A turn that was cut and counted nothing leaves the total before it, so that the next one has what both spent. One that did
					// count something is already in the record: the next one would count it again, so it stays without a total to compare with.
					...(account ? { account } : whole?.session ? { spent: whole.session } : whole?.account ? {} : { ...(earlier?.account ? { account: earlier.account } : {}), ...(earlier?.spent ? { spent: earlier.spent } : {}) }),
				};
		if (!whole) return reply;
		const { session: _total, ...usage } = whole;
		if (resumedFrom === null) return { ...reply, turnUsage: usage };
		if (!account) return { ...reply, turnUsage: (earlier?.spent ? turnOfSession(cli, whole, earlier.spent) : null) ?? usage };
		const own = earlier?.account ? accountSince(account, earlier.account) : null;
		return { ...reply, tokens: own ? { input: accountInput(own), output: accountOutput(own) } : null, turnUsage: { ...usage, account: own, everyone: null, models: null } };
	}

	private askOrchestrator(text: string): void {
		const config = this.chat.orchestrator;
		const generation = this.generation;
		this.flushTurn?.();
		this.noteCorrection(text);
		const turnId = String(++this.turn);
		this.currentTurn = turnId;
		const parent = `poda-terminal:${this.terminalId}:${turnId}`;
		// The task goes on only when the words say it; otherwise this turn opens one of its own.
		const last = this.lastOrchestratorTurn?.epoch === this.conversationEpoch ? this.lastOrchestratorTurn : null;
		const said = needHash(text);
		const tied = last ? turnLink(text, said === last.said) : null;
		const link = last && tied ? { kind: tied, turn: last.parent } : undefined;
		const task = link ? last!.task : parent;
		this.lastOrchestratorTurn = { parent, epoch: this.conversationEpoch, task, said };
		const live: { readonly turnId: string; readonly outbox: PodaTurnOutbox; native?: boolean; call?: PodaOrchestratorCall; returned?: number } = { turnId, outbox: new PodaTurnOutbox() };
		this.live = live;
		// Anything the user said that asks for paid models only holds for what the orchestrator delegates afterwards.
		const startedAt = Date.now();
		const asked = this.orchestratorSession;
		const resumed = asked !== null;
		const beforeQuota = this.freshQuotaAt(accountOfOrchestrator(config.cli, config.model), startedAt);
		const source = spendSource({ harness: config.cli, model: config.model });
		let askedBefore: PodaAccountReading | null = null;
		if (!beforeQuota) void this.askQuota(source)?.then((read) => void (askedBefore = read));
		this.orchestratorProgress = null;
		this.host.setChat({ pending: { slot: config.cli, startedAt, bytes: 0 }, progress: null });
		this.refreshProgress(startedAt);
		const call: PodaOrchestratorCall = this.deps.orchestrator.send({
			config,
			text,
			sessionId: this.orchestratorSession,
			workingDir: this.deps.workingDir,
			cleanSpecialists: this.chat.clean,
			terminalId: this.terminalId,
			turnId,
			dataFloor: this.dataFloor,
			inbox: live.outbox.address,
			namedSlots: namedAgentSlots(text, this.chat.agents.map((agent) => agent.slot)),
			sources: userMessageSources(this.typedUserTexts),
			manos: this.manosActive(),
			onLine: (line) => live.outbox.heard(line),
			onUnsent: (uuid) => live.outbox.markUnsent(uuid),
			onActivity: ({ text: activity }) => {
				if (generation !== this.generation) return;
				this.markHeld(live.outbox.collect(), "delivered");
				if (this.chat.pending) this.orchestratorProgress = activity;
				const compactNotice = activity.startsWith("Contexto compactado por Claude Code");
				this.say(compactNotice ? "system" : "tool", activity, "PODA", undefined, turnId);
				this.refreshProgress();
			},
		});
		if (call.native === true) {
			live.native = true;
			live.outbox.useNative();
			live.call = call;
		}
		// `idu_do` has just been opened with the code that is on disk now.
		const build: PodaTurnBuild = { ...podaScreenBuild(), tool: this.deps.delegations ? podaCodeHash() : null, live: call.native === true ? "native" : "result", manos: this.manosActive(), clean: this.chat.clean !== false };
		this.call = call;
		this.callDone = call.done;
		void call.done
			.catch((err) => ({ ok: false, text: message(err), slot: config.cli, harness: config.cli, model: config.model, sessionId: null, durationMs: 0, tokens: null, notes: [] as string[], contextTokens: null, contextLimit: null, modelId: null, cacheTokens: null as number | null, costUsd: null as number | null }))
			.then((whole) => {
				this.call = null;
				const reply = this.ownFigures(config.cli, whole, asked);
				const violated = "violation" in reply && reply.violation === true;
				// Nothing of what follows waits, so a message is either among these or written when the turn is over.
				const undelivered = live.outbox.withdraw();
				this.live = null;
				const messages = { delivered: live.outbox.delivered.length, unconfirmed: live.outbox.unconfirmed.length, returned: undelivered.length + (live.returned ?? 0) };
				this.closeTurn({ parent, task, link, source, config, reply, session: this.sessionTotal, resumed, before: beforeQuota, askedBefore: () => askedBefore, cancelled: this.cancelledTurn === turnId, startedAt, endedAt: Date.now(), build, messages });
				if (call.native === true && claudeNativeFallbackActive()) this.say("system", "El canal directo de mensajes con Claude falló en este turno. Hasta que reinicies PODA uso el de antes: lo que escribas a mitad de turno llegará con el siguiente resultado.");
				this.markHeld(live.outbox.delivered, "delivered");
				// Claude Code gives the cost of the whole session when it resumes one: added at every turn, it would count the past again.
				const usage = "turnUsage" in reply ? (reply.turnUsage ?? null) : null;
				const turnCost = usage
					? turnCostOf({ cli: config.cli, model: config.model, resumed, usage }, source, sharedPriceBook()).usd
					: (reply.costUsd ?? estimateTurnCostUsd(config.model, reply.tokens, reply.cacheTokens));
				const nextCost = turnCost && turnCost > 0 ? this.chat.cost + turnCost : this.chat.cost;
				if (reply.ok && reply.sessionId && generation === this.generation) {
					this.orchestratorSession = reply.sessionId;
					// Every CLI is remembered, so that idu_do can tell what was done whichever one did it. /resumen of Claude still
					// lists Claude's own sessions, which hold more.
					try {
						this.deps.memory?.record(config.cli, reply.sessionId, [text, ...live.outbox.delivered.map((held) => held.text)].join("\n\n"), reply.text, reply.contextTokens, {
							cacheTokens: reply.cacheTokens ?? null,
							costUsd: nextCost,
							contextLimit: reply.contextLimit ?? null,
							modelId: reply.modelId ?? null,
						});
					} catch {
						// /resumen only misses this exchange.
					}
				}
				// A session that did something a clean one does not is not resumed: the next message opens a new one.
				if (violated && generation === this.generation) this.orchestratorSession = null;
				if (generation === this.generation) {
					const contextUpdate: { context?: number; cacheTokens?: number | null; contextLimit?: number | null; contextModel?: string | null } = {};
					if (reply.contextTokens !== null) contextUpdate.context = reply.contextTokens;
					if (reply.cacheTokens !== undefined) contextUpdate.cacheTokens = reply.cacheTokens;
					if (reply.contextLimit !== undefined) contextUpdate.contextLimit = reply.contextLimit;
					if (reply.modelId !== undefined) contextUpdate.contextModel = reply.modelId;
					if (violated) {
						contextUpdate.contextLimit = null;
						contextUpdate.contextModel = null;
					}
					if (Object.keys(contextUpdate).length > 0) this.host.setChat(contextUpdate);
				}
				if (turnCost && turnCost > 0) this.host.setChat({ cost: nextCost });
				const tokens = reply.tokens ? ` · ${reply.tokens.input ?? "?"} de entrada, ${reply.tokens.output ?? "?"} de salida` : "";
				if (!reply.ok && reply.text.startsWith("No pude confirmar")) this.unconfirmedStops.push(reply.text);
				// Whatever this turn started ends with it, also when `idu_do` could not stop it. Its results are all delivered or unwanted by now.
				this.chainStop(turnId, this.cancelledTurn === turnId ? 0 : TURN_END_GRACE_MS);
				let agents = "";
				try {
					// What the agents of this turn spent is part of what the answer cost: the orchestrator's own figures are the small part.
					const runs = this.deps.info.runs(this.terminalId).filter((run) => run.turnId === turnId);
					const used = agentTokens(runs);
					if (runs.length) agents = ` · sus agentes (${runs.length}): ${used ?? "sin cifras"}`;
				} catch {
					// Without the records the footer only has the orchestrator.
				}
				this.finish(config.cli, reply.ok, reply.text, reply.notes, `${config.cli} · ${config.model} · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}${agents}`, generation, turnId);
				this.tellUnconfirmed(live.outbox.unconfirmed);
				if (this.cancelledTurn === turnId) this.giveBack(undelivered);
				else if (undelivered.length > 0) this.sendHeld(undelivered);
				if (reply.ok && generation === this.generation && !this.chat.pending) this.requestInsight(generation);
			});
	}

	private askSpecialist(slot: string, text: string): void {
		const startedAt = Date.now();
		const generation = this.generation;
		// What the user says next is about this agent, which PODA does not record: a correction then blames nobody.
		this.lastOrchestratorTurn = null;
		this.currentTurn = String(++this.turn);
		const parent = `poda-terminal:${this.terminalId}:${this.currentTurn}`;
		this.orchestratorProgress = null;
		this.host.setChat({ pending: { slot, startedAt, bytes: 0 }, progress: null });
		this.refreshProgress(startedAt);
		const call: PodaAgentCall = this.deps.agents.send({
			slot,
			text,
			parent,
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
				// One that idu-pi could not start spent nothing.
				if (reply.ok || reply.runId) this.recordAux("specialist", parent, startedAt, { harness: reply.harness, model: reply.model, ok: reply.ok, account: reply.account ?? null, source: reply.profile ? spendSource(reply.profile) : null, reply });
				const tokens = reply.tokens ? ` · ${reply.tokens.input ?? "?"} de entrada, ${reply.tokens.output ?? "?"} de salida` : "";
				if (!reply.ok && reply.text.startsWith("No pude confirmar")) this.unconfirmedStops.push(reply.text);
				this.finish(slot, reply.ok, reply.text, reply.notes, `${[reply.harness, reply.model].filter(Boolean).join(" · ")} · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}`, generation, this.currentTurn);
			});
	}
}
