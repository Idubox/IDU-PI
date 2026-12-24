/**
 * Turns of normal use, grouped by the PODA that did them and its settings (`PodaTurnBuild`), to see what changed from one to the next. Pure
 * view over the record: it asks nobody, starts nothing and is only drawn when the user opens it. Turns of another orchestrator, model,
 * version, code or way of delivering messages are never added up together.
 */
import { outcomeOf, type PodaDelegationRecord, type PodaTurnRecord } from "./delegations.js";
import { median } from "./learning.js";
import { shortDuration } from "./results.js";
import { turnTotals } from "./turn-usage.js";

/** Fewer turns than these, on either side, say nothing of a difference. */
export const MIN_TURNS_TO_COMPARE = 5;
const SHOWN_GROUPS = 4;

export interface TurnFigure {
	readonly median: number | null;
	/** How many turns had it: the rest did not say it, which is not zero. */
	readonly known: number;
}

export interface TurnGroup {
	readonly key: string;
	readonly orchestrator: string;
	readonly build: NonNullable<PodaTurnRecord["build"]>;
	readonly cliVersions: readonly string[];
	readonly first: string;
	readonly last: string;
	readonly turns: number;
	readonly failed: number;
	readonly wallMs: TurnFigure;
	/** Part of the turn that the orchestrator was stopped waiting for agents, from 0 to 1. */
	readonly waiting: TurnFigure;
	readonly requests: TurnFigure;
	readonly waits: TurnFigure;
	/** API price of the orchestrator alone, and with its agents when all of them gave theirs. */
	readonly ownUsd: TurnFigure;
	readonly allUsd: TurnFigure;
	readonly runs: number;
	readonly byRole: number;
	readonly notStarted: number;
	/** Runs that had finished and whose process PODA closed. */
	readonly closed: number;
	/** Time that the orchestrator waited for each agent and no other, the longest first. */
	readonly blockedBy: readonly { readonly slot: string; readonly ms: number }[];
	readonly messages: { readonly delivered: number; readonly unconfirmed: number; readonly returned: number };
}

const figure = (values: readonly (number | null | undefined)[]): TurnFigure => {
	const known = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
	return { median: known.length > 0 ? median(known) : null, known: known.length };
};

const askedByRole = (run: PodaDelegationRecord): boolean => /^[a-z]+$/i.test(run.asked) && (run.slot ?? "").toLowerCase().startsWith(`${run.asked.toLowerCase()}-`);

/** The groups, the most recent first, and how many turns are from before their PODA was recorded. */
export function turnGroups(history: readonly PodaDelegationRecord[]): { readonly groups: readonly TurnGroup[]; readonly unknown: number } {
	const byKey = new Map<string, { readonly record: PodaDelegationRecord; readonly turn: PodaTurnRecord }[]>();
	const runsOf = new Map<string, Map<string, PodaDelegationRecord>>();
	let unknown = 0;
	history.forEach((record, index) => {
		if (record.kind === "run" && record.parent) {
			const runs = runsOf.get(record.parent) ?? new Map<string, PodaDelegationRecord>();
			runs.set(record.runId ?? `#${index}`, record);
			runsOf.set(record.parent, runs);
		}
		if (record.kind !== "turn" || !record.turn) return;
		const { turn } = record;
		if (!turn.build) return void (unknown += 1);
		// What the user cut short says nothing of how long the work takes.
		if (turn.cancelled) return;
		const { version, screen, tool, live, manos, clean } = turn.build;
		const key = JSON.stringify([turn.cli, turn.model, turn.effort, version, screen, tool, live, manos, clean, turn.usage?.account?.version ?? null]);
		byKey.set(key, [...(byKey.get(key) ?? []), { record, turn }]);
	});
	const groups = [...byKey].map(([key, turns]): TurnGroup => {
		const { turn } = turns[turns.length - 1]!;
		const totals = turns.map(({ record }) => (record.parent ? turnTotals([record, ...(runsOf.get(record.parent)?.values() ?? [])], record.parent) : null));
		const runs = turns.flatMap(({ record }) => [...(runsOf.get(record.parent ?? "")?.values() ?? [])]);
		const blocked = new Map<string, number>();
		for (const run of runs) {
			const slot = run.ranSlot ?? run.slot;
			if (slot && run.waited && run.waited.aloneMs > 0) blocked.set(slot, (blocked.get(slot) ?? 0) + run.waited.aloneMs);
		}
		const count = (of: "delivered" | "unconfirmed" | "returned"): number => turns.reduce((sum, one) => sum + (one.turn.messages?.[of] ?? 0), 0);
		return {
			key,
			orchestrator: `${turn.cli} · ${turn.model}${turn.effort && turn.effort !== "auto" ? ` · ${turn.effort}` : ""}`,
			build: turn.build!,
			cliVersions: [...new Set(turns.flatMap((one) => (one.turn.build?.cli ? [one.turn.build.cli] : [])))],
			first: turns[0]!.record.at,
			last: turns[turns.length - 1]!.record.at,
			turns: turns.length,
			failed: turns.filter((one) => !one.turn.ok).length,
			wallMs: figure(turns.map((one) => one.turn.wallMs)),
			waiting: figure(turns.map((one) => (typeof one.turn.usage?.times?.waitingMs === "number" && one.turn.wallMs > 0 ? Math.min(1, one.turn.usage.times.waitingMs / one.turn.wallMs) : null))),
			requests: figure(turns.map((one) => one.turn.usage?.requests)),
			waits: figure(turns.map((one) => one.turn.usage?.waiting?.requests)),
			ownUsd: figure(turns.map((one) => one.turn.usage?.everyone?.costUsd ?? one.turn.usage?.costUsd)),
			allUsd: figure(totals.map((one, index) => (one && one.runsWithoutCost === 0 && (turns[index]!.turn.usage?.everyone?.costUsd ?? turns[index]!.turn.usage?.costUsd ?? null) !== null ? one.costUsd : null))),
			runs: runs.length,
			byRole: runs.filter(askedByRole).length,
			notStarted: runs.filter((run) => outcomeOf(run) === "not_started").length,
			closed: runs.filter((run) => run.notes?.some((note) => note.includes("closed after it had finished"))).length,
			blockedBy: [...blocked].map(([slot, ms]) => ({ slot, ms })).sort((a, b) => b.ms - a.ms),
			messages: { delivered: count("delivered"), unconfirmed: count("unconfirmed"), returned: count("returned") },
		};
	});
	return { groups: groups.sort((a, b) => b.last.localeCompare(a.last)), unknown };
}

const decimal = (value: number, digits: number): string => value.toFixed(digits).replace(".", ",");
const usd = (value: number): string => `~$${decimal(value, 2)}`;
const percent = (value: number): string => `${Math.round(value * 100)} %`;

/** `4 min`, `4 min (en 3 de 5)` when some turns did not say it, or `sin dato`. */
const told = (value: TurnFigure, turns: number, write: (value: number) => string): string => (value.median === null ? "sin dato" : `${write(value.median)}${value.known < turns ? ` (en ${value.known} de ${turns})` : ""}`);

function settingsOf({ build }: TurnGroup): string {
	return [`PODA ${build.version}`, `código ${build.screen ?? "?"}${build.tool !== build.screen ? ` (idu_do ${build.tool ?? "?"})` : ""}`, `mensajes ${build.live === "native" ? "por el canal directo" : "con el resultado"}`, ...(build.manos ? ["con /manos"] : []), ...(build.clean ? [] : ["agentes sin limpiar"])].join(" · ");
}

function differences(now: TurnGroup, before: TurnGroup): string[] {
	const found: string[] = [];
	if (now.build.version !== before.build.version || now.build.screen !== before.build.screen || now.build.tool !== before.build.tool) found.push("el código");
	if (now.build.live !== before.build.live) found.push("el canal de mensajes");
	if (now.build.manos !== before.build.manos) found.push("/manos");
	if (now.build.clean !== before.build.clean) found.push("los agentes limpios");
	if (now.cliVersions.join() !== before.cliVersions.join()) found.push("la versión del CLI");
	return found;
}

const change = (now: TurnFigure, before: TurnFigure): string | null => {
	if (now.known < MIN_TURNS_TO_COMPARE || before.known < MIN_TURNS_TO_COMPARE || now.median === null || !before.median) return null;
	const by = Math.round((now.median / before.median - 1) * 100);
	return by === 0 ? "igual" : `${by > 0 ? "+" : "−"}${Math.abs(by)} %`;
};

/** The view of `/resultados versiones`. */
export function turnComparison(history: readonly PodaDelegationRecord[]): string {
	const { groups, unknown } = turnGroups(history);
	const older = unknown > 0 ? `${unknown} turnos son de antes de que PODA apuntara su versión: no se comparan.` : "";
	if (groups.length === 0) return ["Turnos por versión: todavía no hay ninguno con la versión apuntada.", older].filter(Boolean).join("\n");
	const lines = ["Turnos por versión y configuración (uso normal, medianas; los cancelados no cuentan)"];
	for (const group of groups.slice(0, SHOWN_GROUPS)) {
		const { turns } = group;
		lines.push(
			"",
			`${group.orchestrator} — ${turns} ${turns === 1 ? "turno" : "turnos"}, ${group.first.slice(0, 10)}${group.last.slice(0, 10) === group.first.slice(0, 10) ? "" : ` a ${group.last.slice(0, 10)}`}${group.failed > 0 ? `, ${group.failed} con error` : ""}`,
			`  ${settingsOf(group)}${group.cliVersions.length > 0 ? ` · CLI ${group.cliVersions.join(", ")}` : ""}`,
			`  Duración ${told(group.wallMs, turns, shortDuration)} · parado esperando ${told(group.waiting, turns, percent)} · peticiones ${told(group.requests, turns, (value) => decimal(value, 0))} (${told(group.waits, turns, (value) => decimal(value, 0))} solo para esperar)`,
			`  Precio de API: orquestador ${told(group.ownUsd, turns, usd)} · con sus agentes ${told(group.allUsd, turns, usd)}`,
			`  Delegaciones ${group.runs}: ${group.byRole} por rol, ${group.notStarted} sin empezar, ${group.closed} cerradas al quedarse abiertas${group.blockedBy.length > 0 ? ` · más esperados: ${group.blockedBy.slice(0, 3).map(({ slot, ms }) => `${slot} ${shortDuration(ms)}`).join(", ")}` : ""}`,
		);
		const { delivered, unconfirmed, returned } = group.messages;
		if (delivered + unconfirmed + returned > 0) lines.push(`  Mensajes a mitad de turno: ${delivered} entregados, ${unconfirmed} sin confirmar, ${returned} para el turno siguiente`);
	}
	if (groups.length > SHOWN_GROUPS) lines.push("", `Y ${groups.length - SHOWN_GROUPS} grupos más antiguos.`);
	const now = groups[0]!;
	const before = groups.slice(1).find((group) => group.orchestrator === now.orchestrator);
	if (before) {
		const cambios = ([["duración", now.wallMs, before.wallMs], ["parado esperando", now.waiting, before.waiting], ["peticiones", now.requests, before.requests], ["precio del orquestador", now.ownUsd, before.ownUsd], ["precio con agentes", now.allUsd, before.allUsd]] as const).flatMap(([name, a, b]) => {
			const by = change(a, b);
			return by ? [`${name} ${by}`] : [];
		});
		const what = differences(now, before).join(", ");
		lines.push("", cambios.length > 0 ? `El primero frente al anterior con el mismo orquestador (cambió ${what}): ${cambios.join(" · ")}. Las tareas no son las mismas: es un indicio, no una prueba.` : `Aún no se comparan: hacen falta ${MIN_TURNS_TO_COMPARE} turnos en cada grupo (hay ${now.turns} y ${before.turns}).`);
	}
	if (older) lines.push("", older);
	return lines.join("\n");
}
