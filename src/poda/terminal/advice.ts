/**
 * What PODA would have advised, held against what happened: which work deserved an audit, what each auditor gave for its time, and
 * whether the times that the record leads to expect come true. Everything is worked out from the record when it is read: nothing is
 * kept, nothing runs while an agent works, and the orchestrator is not told.
 */
import { isCodeFile } from "./delegate-server.js";
import { outcomeOf, type PodaDelegationRecord } from "./delegations.js";
import { AUDIT_LINK_MS, changesCited, DAY_MS, defectsByRun, LATELY_DAYS, median, minutesBetween, profileOf, quantile, ranSlotOf, roleOf, screenOf } from "./learning.js";

/** Files where a mistake costs more than the audit. */
const DELICATE = /(?:^|[/._-])(?:auth|credentials?|secrets?|security|permissions?|sandbox|kill|delete|migrations?|migrate|crypto|payments?|billing)(?=$|[/._-])/i;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$/i;
/** From this many files of code, one reading misses things. */
const MANY_FILES = 5;
/** Earlier runs that a time to expect needs. */
const MIN_TIMES = 5;
/** The last runs that say what to expect now. */
const TIMES_WINDOW = 30;
/** Audited work needed before the advice can be judged. */
const MIN_AUDITED = 20;

export type AuditReason = "delicate" | "many_files" | "halfway";

/**
 * Why the work of a run deserves an independent audit, or null: the tests and the reading of the orchestrator are enough. Beside
 * another writer the files of both are in its record, so how many there are says nothing of it.
 */
export function auditAdvice(record: PodaDelegationRecord): AuditReason | null {
	const code = (record.changed ?? []).filter((path) => isCodeFile(path) && !TEST_FILE.test(path.replace(/\\/g, "/")));
	if (code.length === 0) return null;
	if (code.some((path) => DELICATE.test(path.replace(/\\/g, "/")))) return "delicate";
	if (code.length >= MANY_FILES && record.exclusive !== false) return "many_files";
	return outcomeOf(record) === "finished" ? null : "halfway";
}

export interface AuditAdviceTally {
	/** Work that changed files, and how much of it PODA would have had audited. */
	readonly works: number;
	readonly advised: Readonly<Record<AuditReason, number>>;
	/** Work that was audited, by what PODA would have said, and in how much of it a problem was found. */
	readonly yes: { readonly audited: number; readonly found: number };
	readonly no: { readonly audited: number; readonly found: number };
}

/** The advice against the audits that were made. Of work that nobody audited, nothing is known. */
export function auditAdviceTally(records: readonly PodaDelegationRecord[]): AuditAdviceTally {
	const defects = defectsByRun(records);
	const audited = new Set(records.flatMap((record) => [...(record.audited ? [record.audited] : []), ...Object.keys(record.attributed ?? {})]));
	const tally = { works: 0, advised: { delicate: 0, many_files: 0, halfway: 0 }, yes: { audited: 0, found: 0 }, no: { audited: 0, found: 0 } };
	for (const record of records) {
		if (record.kind !== "run" || record.wrote !== true || !record.changed?.length) continue;
		const advised = auditAdvice(record);
		tally.works += 1;
		if (advised) tally.advised[advised] += 1;
		if (!record.runId || !audited.has(record.runId)) continue;
		const side = advised ? tally.yes : tally.no;
		side.audited += 1;
		if ((defects.get(record.runId) ?? 0) > 0) side.found += 1;
	}
	return tally;
}

export interface AuditorTally {
	readonly slot: string;
	/** Audits that found something, and those that found nothing and said so. */
	readonly useful: number;
	readonly clean: number;
	/** Blocked, left halfway or shown only a part: they prove nothing. */
	readonly open: number;
	/** Finished without a problem and without saying it, or about something that was not a change. */
	readonly other: number;
	/** Did not start, failed or was stopped: its CLI or its account, never what its reviews are worth. */
	readonly broken: number;
	readonly usualMs: number | null;
	readonly problems: { readonly critical: number; readonly high: number; readonly medium: number };
	/** Files it pointed at, and how many of them were changed in the hours after it. */
	readonly cited: number;
	readonly attended: number;
}

export function auditorTallies(records: readonly PodaDelegationRecord[]): AuditorTally[] {
	type Row = { slot: string; useful: number; clean: number; open: number; other: number; broken: number; problems: { critical: number; high: number; medium: number }; cited: number; attended: number; times: number[] };
	const rows = new Map<string, Row>();
	for (const record of records) {
		const slot = ranSlotOf(record);
		if (record.kind !== "run" || !slot || roleOf(slot) !== "audit") continue;
		const row = rows.get(slot) ?? { slot, useful: 0, clean: 0, open: 0, other: 0, broken: 0, problems: { critical: 0, high: 0, medium: 0 }, cited: 0, attended: 0, times: [] };
		rows.set(slot, row);
		const outcome = outcomeOf(record);
		if (outcome !== "finished" && outcome !== "incomplete") {
			row.broken += 1;
			continue;
		}
		if (outcome === "finished" && typeof record.durationMs === "number") row.times.push(record.durationMs);
		if ((record.defects ?? 0) + (record.unattributed ?? 0) + (record.orchestrator ?? 0) > 0) row.useful += 1;
		else if (record.clean === true || record.verdict === "clean") row.clean += 1;
		else if (record.verdict || outcome === "incomplete") row.open += 1;
		else row.other += 1;
		if (record.severity) for (const level of ["critical", "high", "medium"] as const) row.problems[level] += record.severity[level] ?? 0;
		if (!record.cited?.length) continue;
		const ended = Date.parse(record.at);
		const screen = screenOf(record.parent);
		const after = records
			.filter((later) => {
				const at = Date.parse(later.at);
				return later !== record && at > ended && at - ended <= AUDIT_LINK_MS && screen !== null && screenOf(later.parent) === screen;
			})
			.flatMap((later) => later.changed ?? []);
		row.cited += record.cited.length;
		row.attended += record.cited.filter((file) => changesCited(after, file)).length;
	}
	return [...rows.values()].map(({ times, ...row }) => ({ ...row, usualMs: times.length > 0 ? median(times) : null })).sort((a, b) => b.useful + b.clean - (a.useful + a.clean) || a.slot.localeCompare(b.slot));
}

/**
 * How often the time of a finished run fell where half of the earlier ones of the same agent, CLI and model did. A good forecast
 * is right half of the times: much less, and the times say little; much more, and they are wider than they need to be.
 */
export function timeForecast(records: readonly PodaDelegationRecord[]): { readonly runs: number; readonly inside: number } {
	const seen = new Map<string, number[]>();
	let runs = 0;
	let inside = 0;
	for (const record of records) {
		const slot = ranSlotOf(record);
		if (record.kind !== "run" || !slot || outcomeOf(record) !== "finished" || typeof record.durationMs !== "number" || record.durationMs <= 0) continue;
		const key = `${slot}|${profileOf(record)}`;
		const before = seen.get(key) ?? [];
		seen.set(key, before);
		if (before.length >= MIN_TIMES) {
			runs += 1;
			if (record.durationMs >= quantile(before, 0.25) && record.durationMs <= quantile(before, 0.75)) inside += 1;
		}
		before.push(record.durationMs);
		if (before.length > TIMES_WINDOW) before.shift();
	}
	return { runs, inside };
}

/** What /aprendizaje says of all this; nothing where there is nothing to hold it against. */
export function adviceSummary(history: readonly PodaDelegationRecord[], nowMs: number): string {
	const lately = history.filter((record) => {
		const age = nowMs - Date.parse(record.at);
		return age >= 0 && age <= LATELY_DAYS * DAY_MS;
	});
	const lines: string[] = [];
	const auditors = auditorTallies(lately);
	if (auditors.length > 0) {
		lines.push("Auditores (con problemas · limpias · sin conclusión · otras; las que no arrancaron o se cortaron van aparte, no son calidad):");
		for (const row of auditors) {
			const { critical, high, medium } = row.problems;
			const levels = critical + high + medium > 0 ? ` · ${critical} críticos, ${high} altos, ${medium} medios` : "";
			const attended = row.cited > 0 ? ` · ${row.attended} de ${row.cited} archivos señalados se tocaron después` : "";
			const time = row.usualMs === null ? "" : ` · ${minutesBetween({ low: row.usualMs, high: row.usualMs }).replace("under", "menos de")}`;
			lines.push(`${row.slot.padEnd(11)} ${row.useful} · ${row.clean} · ${row.open} · ${row.other}${time}${levels}${attended}${row.broken > 0 ? ` · ${row.broken} sin arrancar o cortadas` : ""}`);
		}
	}
	const advice = auditAdviceTally(lately);
	if (advice.works > 0) {
		if (lines.length > 0) lines.push("");
		const { delicate, many_files: many, halfway } = advice.advised;
		const audited = advice.yes.audited + advice.no.audited;
		lines.push(
			"Consejo de auditoría en sombra (no se le dice a nadie):",
			`· De ${advice.works} trabajos con cambios, PODA habría pedido auditar ${delicate + many + halfway}: ${delicate} por archivos delicados, ${many} por muchos archivos y ${halfway} por quedar a medias.`,
			audited === 0
				? "· Ninguno de ellos tiene una auditoría atribuida: no se puede juzgar."
				: `· Se auditaron ${advice.yes.audited} de esos, con problemas en ${advice.yes.found}; y ${advice.no.audited} de los otros, con problemas en ${advice.no.found}. De los que nadie auditó no se sabe nada.${audited < MIN_AUDITED ? ` Con menos de ${MIN_AUDITED} no se puede juzgar.` : ""}`,
		);
	}
	const forecast = timeForecast(lately);
	if (forecast.runs > 0) {
		if (lines.length > 0) lines.push("");
		lines.push(`Tiempos previstos: ${forecast.inside} de ${forecast.runs} trabajos tardaron lo que se esperaba de su agente (con un margen bien puesto sería la mitad).`);
	}
	return lines.join("\n");
}
