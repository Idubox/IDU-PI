/**
 * PODA terminal — what a mission looks like, built only from its journal.
 *
 * A running mission and a finished one use the same events, so both are drawn by
 * the same code. Nothing here decides or launches anything.
 */
import { createHash } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PodaV01MissionSpec } from "../p07-5-mission-runtime.js";

export interface PodaTerminalEvent {
	readonly at: string;
	readonly type: string;
	readonly data: Record<string, unknown>;
}

export type PodaTone = "plain" | "good" | "bad" | "warn" | "agent" | "brain" | "dim";

export interface PodaTimelineLine {
	readonly at: string;
	readonly tone: PodaTone;
	readonly who: string;
	readonly text: string;
	/** Hidden until the user asks for the technical events. */
	readonly technical: boolean;
}

export type PodaMissionStatus = "preparing" | "running" | "completed" | "failed" | "cancelled" | "rejected" | "interrupted";

export interface PodaMissionView {
	missionId: string;
	title: string;
	real: boolean;
	status: PodaMissionStatus;
	/** Literal status of the mission result. */
	result: string | null;
	startedAt: string | null;
	durationMs: number | null;
	model: string | null;
	turn: number;
	requests: number;
	budget: { gross: number | null; fresh: number | null; turns: number | null };
	used: { gross: number; fresh: number; turns: number };
	tokens: { input: number; cached: number; output: number };
	quota: { fiveHours: number | null; week: number | null };
	units: Map<string, { status: string; failures: number }>;
	files: Set<string>;
	verdict: string | null;
	cleaned: boolean | null;
	lines: PodaTimelineLine[];
}

export function createPodaMissionView(missionId: string): PodaMissionView {
	return {
		missionId,
		title: missionId,
		real: false,
		status: "preparing",
		result: null,
		startedAt: null,
		durationMs: null,
		model: null,
		turn: 0,
		requests: 0,
		budget: { gross: null, fresh: null, turns: null },
		used: { gross: 0, fresh: 0, turns: 0 },
		tokens: { input: 0, cached: 0, output: 0 },
		quota: { fiveHours: null, week: null },
		units: new Map(),
		files: new Set(),
		verdict: null,
		cleaned: null,
		lines: [],
	};
}

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

export function formatPodaNumber(value: number): string {
	return Math.round(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

const STOP_REASONS: Readonly<Record<string, string>> = {
	criteria_satisfied: "todo lo pedido está cumplido",
	max_attempts_reached: "se acabaron los intentos",
	no_verifiable_progress: "dejó de avanzar",
	retry_options_exhausted: "no queda otra forma de reintentar",
	budget_admission_rejected: "la siguiente petición no cabía en el presupuesto",
	budget_or_limit_guard: "llegó a un límite de la misión",
	billing_gate: "la cuota de la cuenta no deja seguir",
	cancelled: "se canceló",
	work_unit_criteria_unmet: "una parte sigue sin cumplir",
};

const RETRY_RESULTS: Readonly<Record<string, string>> = { corrected: "corrigió el fallo", not_corrected: "no lo corrigió" };

const TOOLS: Readonly<Record<string, string>> = {
	read: "lee",
	write: "escribe",
	edit: "edita",
	bash: "ejecuta",
	grep: "busca en",
	find: "busca en",
	ls: "lista",
};

function finalStatus(value: string): PodaMissionStatus {
	if (value === "completed" || value === "rejected" || value === "cancelled") return value;
	return value.includes("cancel") ? "cancelled" : "failed";
}

function setUnit(view: PodaMissionView, unit: Record<string, unknown>): void {
	const id = text(unit.workUnitId);
	if (id) view.units.set(id, { status: text(unit.status), failures: list(unit.failures).length });
}

/** Adds one event to the view. Unknown events are kept as technical lines, never dropped. */
export function applyPodaMissionEvent(view: PodaMissionView, event: PodaTerminalEvent): void {
	const d = event.data;
	const say = (who: string, message: string, tone: PodaTone = "plain", technical = false): void => {
		view.lines.push({ at: event.at, tone, who, text: message, technical });
	};
	const reasons = list(d.reasons).map(String).join("; ");
	switch (event.type) {
		case "mission_started": {
			const budget = record(d.budget);
			view.status = "running";
			view.startedAt = event.at;
			view.real = d.upstreamMode === "real_provider";
			view.model = text(record(d.executor).model) || null;
			view.budget = {
				gross: number(budget.maxGrossTokens),
				fresh: number(budget.maxNewTokens),
				turns: number(budget.maxTurns),
			};
			say("PODA", `Misión iniciada con ${view.model ?? "modelo desconocido"}${view.real ? "" : " (ensayo, cifras simuladas)"}`);
			break;
		}
		case "broker_started":
			say("PODA", "Contenedor aislado en marcha", "dim");
			break;
		case "work_unit_checked": {
			setUnit(view, d);
			const failures = list(d.failures).length;
			const ok = d.status === "satisfied";
			say("Control", `${text(d.workUnitId)}: ${ok ? "cumple" : `falta corregir (${failures} ${failures === 1 ? "fallo" : "fallos"})`}`, ok ? "good" : "warn");
			break;
		}
		case "work_unit_skipped":
			say("PODA", `${text(d.workUnitId)} ya estaba hecho: no gasta modelo`, "good");
			break;
		case "billing_before_turn":
			view.quota = { fiveHours: number(d.remaining5hPct), week: number(d.remainingWeeklyPct) };
			if (d.ok === false) say("Cuota", `No deja continuar: ${reasons}`, "bad");
			break;
		case "budget_guard":
			if (d.allowed === false) say("Límite", `Presupuesto: ${reasons}`, "bad");
			break;
		case "turn_started":
			view.turn = number(d.turn) ?? view.turn;
			view.used.turns = Math.max(view.used.turns, view.turn);
			say("PODA", `Turno ${view.turn}${d.workUnitId ? ` · ${text(d.workUnitId)}` : ""}${d.kind === "planned" ? "" : " · corrección"}`, "brain");
			break;
		case "tool_event": {
			const path = text(d.path);
			const tool = text(d.toolName);
			if (path && d.isError !== true && (tool === "write" || tool === "edit")) view.files.add(path);
			say("Agente", `${TOOLS[tool] ?? tool} ${path}${d.isError === true ? "  (rechazado)" : ""}`.trim(), d.isError === true ? "bad" : "agent");
			break;
		}
		case "executor_response":
			for (const file of list(d.changedFiles)) view.files.add(String(file));
			if (text(d.summary)) say("Agente", text(d.summary).replace(/^\[[^\]]*\]\s*/, ""), d.ok === false ? "bad" : "agent");
			break;
		case "request_telemetry": {
			const usage = record(d.usage);
			view.requests += 1;
			view.tokens.input += Math.max(0, number(usage.input) ?? 0);
			view.tokens.cached += Math.max(0, number(usage.cached) ?? 0);
			view.tokens.output += Math.max(0, number(usage.output) ?? 0);
			say("Modelo", `Petición ${view.requests}: ${formatPodaNumber(number(usage.input) ?? 0)} de entrada, ${formatPodaNumber(number(usage.cached) ?? 0)} de caché, ${formatPodaNumber(number(usage.output) ?? 0)} de salida`, "dim", true);
			break;
		}
		case "consumption":
			view.used.gross += Math.max(0, number(d.grossTokens) ?? 0);
			view.used.fresh += Math.max(0, number(d.newTokens) ?? 0);
			break;
		case "verification": {
			const unit = record(d.workUnit);
			setUnit(view, unit);
			const unmet = Boolean(unit.workUnitId) && unit.status !== "satisfied";
			const passed = d.verifiedPass === true && !unmet;
			say("Pellizco", passed ? "Comprobado: pasa" : `Comprobado: todavía no pasa${unmet ? ` (${text(unit.workUnitId)})` : ""}`, passed ? "good" : "warn");
			break;
		}
		case "retry_decided":
			say("Cerebelo", `Reintento elegido: ${d.option === "fresh_clause" ? "sesión nueva con el nombre de la regla fallada" : "sesión nueva, solo con los números de los fallos"}`, "brain");
			break;
		case "retry_finished":
			say("Cerebelo", `Resultado del reintento: ${RETRY_RESULTS[text(d.result)] ?? "sin conclusión"}`, "brain", true);
			break;
		case "corrective_turn_generated":
			say("PODA", "Prepara un turno de corrección", "brain");
			break;
		case "preventive_pause_recovered":
			say("PODA", "Pausa preventiva: guarda el avance y sigue en una sesión más ligera", "warn");
			break;
		case "budget_admission_rejected":
			say("Límite", "Una petición no cabía en el presupuesto y no se envió", "warn");
			break;
		case "supervised_cycle_stop":
			say("PODA", `Se detiene: ${STOP_REASONS[text(d.reason)] ?? text(d.reason)}`, d.reason === "criteria_satisfied" ? "good" : "warn");
			break;
		case "cancellation_requested":
			say("PODA", d.reason === "deadline" ? "Se acabó el tiempo de la misión" : "Cancelación pedida", "warn");
			break;
		case "broker_stopped":
			view.cleaned = d.leftoversFound !== true;
			say("PODA", view.cleaned ? "Contenedor y red eliminados" : "Quedaron restos del contenedor", view.cleaned ? "dim" : "bad");
			break;
		case "mission_finished": {
			const usage = record(d.ledgerUsage);
			view.result = text(d.status);
			view.status = finalStatus(view.result);
			view.durationMs = number(d.durationMs);
			view.used = {
				gross: Math.max(0, number(usage.grossTokens) ?? view.used.gross),
				fresh: Math.max(0, number(usage.newTokens) ?? view.used.fresh),
				turns: Math.max(0, number(usage.turnsStarted) ?? view.used.turns),
			};
			view.verdict = text(d.pellizcoStatus) || null;
			say("PODA", view.status === "completed" ? "Misión completada" : `Misión terminada: ${view.result}${reasons ? `. ${reasons}` : ""}`, view.status === "completed" ? "good" : "bad");
			break;
		}
		default:
			say("Técnico", event.type.replaceAll("_", " "), "dim", true);
	}
}

/** Reads a journal. A cut last line, from a mission stopped by force, is ignored. */
export function readPodaMissionView(journalPath: string): PodaMissionView | null {
	let view: PodaMissionView | null = null;
	for (const line of readFileSync(journalPath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const event = JSON.parse(line) as PodaTerminalEvent & { missionId: string };
			if (!event || typeof event.type !== "string") continue;
			view ??= createPodaMissionView(String(event.missionId));
			applyPodaMissionEvent(view, { at: String(event.at), type: event.type, data: record(event.data) });
		} catch {
			// Not a complete event.
		}
	}
	return view;
}

export interface PodaRecordedMission {
	readonly kind: "recorded";
	readonly key: string;
	readonly missionId: string;
	readonly journalPath: string;
	readonly view: PodaMissionView;
}

export interface PodaPreparedMission {
	readonly kind: "prepared";
	readonly key: string;
	readonly missionId: string;
	readonly missionPath: string;
	readonly specSha256: string;
	readonly spec: PodaV01MissionSpec;
	/** Why it cannot be launched from this copy of PODA, or null. */
	readonly blocked: string | null;
}

/** Folders of a mission that hold its work, not other missions. */
const SKIPPED = new Set(["node_modules", ".git", "dist", "workspace", "workspace-baseline", "broker", "broker-control", "broker-state", "pi-agent", "pi-session", "state", "memory", "verification", "work-unit-checks"]);

function findFiles(root: string, name: string, depth: number, found: string[] = []): string[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return found;
	}
	for (const entry of entries) {
		if (entry.isFile() && entry.name === name) found.push(join(root, entry.name));
		else if (entry.isDirectory() && depth > 0 && !SKIPPED.has(entry.name)) findFiles(join(root, entry.name), name, depth - 1, found);
	}
	return found;
}

export function listPodaRecordedMissions(roots: readonly string[]): PodaRecordedMission[] {
	const found = new Map<string, PodaRecordedMission>();
	for (const journalPath of new Set(roots.flatMap((root) => findFiles(root, "journal.jsonl", 8)))) {
		const view = readPodaMissionView(journalPath);
		if (!view?.startedAt) continue;
		if (view.status === "running") view.status = "interrupted";
		// Evidence folders hold copies of the same journal.
		const key = `${view.missionId}@${view.startedAt}`;
		if (!found.has(key)) found.set(key, { kind: "recorded", key, missionId: view.missionId, journalPath, view });
	}
	return [...found.values()].sort((a, b) => b.view.startedAt!.localeCompare(a.view.startedAt!));
}

/** Real missions already prepared and never launched. */
export function listPodaPreparedMissions(params: {
	readonly roots: readonly string[];
	readonly registryPath: string;
	readonly revisionSha: string | null;
	readonly treeClean: boolean;
}): PodaPreparedMission[] {
	const used = new Set<string>();
	if (existsSync(params.registryPath)) {
		const registry = JSON.parse(readFileSync(params.registryPath, "utf8")) as { used?: { specSha256?: string }[] };
		for (const entry of registry.used ?? []) used.add(String(entry.specSha256));
	}
	const found = new Map<string, PodaPreparedMission>();
	for (const missionPath of new Set(params.roots.flatMap((root) => findFiles(root, "mission.json", 8)))) {
		// A damaged or vanished file is one mission less, never a list less.
		try {
			const bytes = readFileSync(missionPath);
			const specSha256 = createHash("sha256").update(bytes).digest("hex");
			if (used.has(specSha256) || found.has(specSha256)) continue;
			const spec = JSON.parse(bytes.toString("utf8")) as PodaV01MissionSpec;
			if (spec?.upstream?.mode !== "real_provider" || !spec.missionContract?.independentVerifier || !spec.authorization) continue;
			const budget = spec.missionContract.budget as unknown as Record<string, unknown> | undefined;
			const approved = spec.missionContract.independentVerifier.approvedRevisionSha;
			const complete =
				typeof approved === "string" && typeof spec.executor?.model === "string" && typeof spec.missionContract.objective === "string" && typeof spec.missionContract.missionId === "string" &&
				["maxNewTokens", "maxGrossTokens", "maxTurns", "maxAdditionalUsd"].every((field) => typeof budget?.[field] === "number" && Number.isFinite(budget[field] as number));
			if (!complete) continue;
			// A launcher of the campaign leaves this mark: that copy already had its attempt.
			if (existsSync(join(dirname(missionPath), "STARTED.txt"))) continue;
			const blocked =
				approved.toLowerCase() !== params.revisionSha?.toLowerCase()
					? `Se aprobó para la versión ${approved.slice(0, 8)} de PODA y esta es ${params.revisionSha?.slice(0, 8) ?? "desconocida"}.`
					: params.treeClean
						? null
						: "Esta copia de PODA tiene cambios sin guardar: una misión real exige la versión aprobada exacta.";
			found.set(specSha256, { kind: "prepared", key: specSha256, missionId: spec.missionContract.missionId, missionPath, specSha256, spec, blocked });
		} catch {
			continue;
		}
	}
	return [...found.values()].sort((a, b) => Number(Boolean(a.blocked)) - Number(Boolean(b.blocked)) || a.missionId.localeCompare(b.missionId));
}
