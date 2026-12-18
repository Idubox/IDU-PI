/**
 * Recovery of broker reservations after the broker stopped without settling them (R-1).
 *
 * The broker writes a journal before a request may leave: `reserved` (budget held, nothing sent) and then
 * `send_started` (the request is about to be handed to the transport). Settlements are the accounting rows, one per
 * request id. A reserved id with no settlement is settled here: imputed in full when its send had started, released
 * when it provably never left. Pure function: the broker and the controller both use it.
 */

export interface PodaRecoveredRow {
	readonly requestId: string;
	readonly settlement: "recovered_imputed" | "recovered_released";
	readonly requestSent: boolean | null;
	readonly reservation: { readonly gross: number; readonly newTokens: number };
	readonly usage: { readonly observed: false; readonly simulated: false; readonly gross: number; readonly newTokens: number };
}

export interface PodaReservationRecovery {
	/** Rows to append to the accounting file, one per reservation that had no settlement. */
	readonly rows: PodaRecoveredRow[];
	/** Totals of every settlement once the rows are appended, one row per request id. */
	readonly settledGross: number;
	readonly settledNewTokens: number;
	/** Reservations whose send had started and that now hold no settlement before these rows: imputed. */
	readonly imputed: number;
	readonly released: number;
	/** Anomalies found: duplicated ids or settlements. They are reported, never summed twice. */
	readonly problems: string[];
}

export function podaRecoverReservations(journalText: string, accountingText: string): PodaReservationRecovery {
	// Every line that is a complete JSON object counts, also a last one whose newline was never written: a cut-short
	// object never parses, because it lacks its closing brace.
	const lines = (text: string): unknown[] => {
		const out: unknown[] = [];
		for (const part of text.split("\n")) {
			if (part.length === 0) continue;
			try {
				const value: unknown = JSON.parse(part);
				if (value !== null && typeof value === "object" && !Array.isArray(value)) out.push(value);
			} catch {
				// A damaged line is not evidence of anything.
			}
		}
		return out;
	};
	const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
	const problems: string[] = [];
	const reserved = new Map<string, { gross: number; newTokens: number }>();
	const started = new Set<string>();
	for (const entry of lines(journalText)) {
		const e = entry as { type?: unknown; id?: unknown; gross?: unknown; newTokens?: unknown };
		if (typeof e.id !== "string" || e.id.length === 0) continue;
		if (e.type === "reserved") {
			const gross = count(e.gross);
			const newTokens = count(e.newTokens);
			if (gross === null || newTokens === null) problems.push(`reservation ${e.id} has no valid amounts`);
			else if (reserved.has(e.id)) problems.push(`reservation ${e.id} was journaled twice`);
			else reserved.set(e.id, { gross, newTokens });
		} else if (e.type === "send_started") started.add(e.id);
	}
	// One figure per id, the higher of each amount. A row with a damaged amount settles nothing: what can be read of it
	// is kept, so that its total never falls, and the reservation is recovered as if the row were missing.
	const settledIds = new Map<string, { gross: number; newTokens: number }>();
	const damaged = new Map<string, { gross: number; newTokens: number }>();
	for (const entry of lines(accountingText)) {
		const row = entry as { requestId?: unknown; settlement?: unknown; usage?: { gross?: unknown; newTokens?: unknown } };
		if (typeof row.settlement !== "string" || typeof row.requestId !== "string") continue;
		const gross = count(row.usage?.gross);
		const newTokens = count(row.usage?.newTokens);
		const into = gross === null || newTokens === null ? damaged : settledIds;
		if (into === damaged) problems.push(`the settlement of request ${row.requestId} has no valid amounts`);
		const previous = into.get(row.requestId);
		if (previous && into === settledIds) problems.push(`request ${row.requestId} was settled twice; counted once, with the higher figure`);
		into.set(row.requestId, { gross: Math.max(previous?.gross ?? 0, gross ?? 0), newTokens: Math.max(previous?.newTokens ?? 0, newTokens ?? 0) });
	}
	const totals = new Map(settledIds);
	const rows: PodaRecoveredRow[] = [];
	let imputed = 0;
	let released = 0;
	for (const [requestId, reservation] of reserved) {
		if (settledIds.has(requestId)) continue;
		const sendStarted = started.has(requestId);
		const known = damaged.get(requestId);
		const gross = Math.max(sendStarted ? reservation.gross : 0, known?.gross ?? 0);
		const newTokens = Math.max(sendStarted ? reservation.newTokens : 0, known?.newTokens ?? 0);
		rows.push({
			requestId,
			settlement: sendStarted ? "recovered_imputed" : "recovered_released",
			// Unknown when the send started; false when it provably never did.
			requestSent: sendStarted ? null : false,
			reservation,
			usage: { observed: false, simulated: false, gross, newTokens },
		});
		if (sendStarted) imputed += 1;
		else released += 1;
		totals.set(requestId, { gross, newTokens });
	}
	let settledGross = 0;
	let settledNewTokens = 0;
	for (const id of new Set([...totals.keys(), ...damaged.keys()])) {
		settledGross += Math.max(totals.get(id)?.gross ?? 0, damaged.get(id)?.gross ?? 0);
		settledNewTokens += Math.max(totals.get(id)?.newTokens ?? 0, damaged.get(id)?.newTokens ?? 0);
	}
	return { rows, settledGross, settledNewTokens, imputed, released, problems };
}

/** The accounting line for a recovered settlement: the broker and the controller write the same shape. */
export function podaRecoveredRowLine(row: PodaRecoveredRow, at: string, missionId: string): string {
	return JSON.stringify({
		schemaVersion: 1,
		at,
		missionId,
		status: row.settlement === "recovered_imputed" ? "recovered" : "released",
		reason: "broker_stopped_without_settlement",
		...row,
	});
}

/** The parts of `node:fs` a durable append needs; the broker passes its own `fs`. */
export interface PodaDurableFs {
	openSync(path: string, flags: string): number;
	fstatSync(fd: number): { size: number };
	readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
	writeSync(fd: number, buffer: Buffer, offset: number, length: number): number;
	fsyncSync(fd: number): void;
	closeSync(fd: number): void;
}

/**
 * Appends one line and returns only once all of it is written and fsynced. A short write is continued; a write that
 * makes no progress throws. A line left without its newline by an earlier crash is closed first, so it cannot swallow
 * this one.
 */
export function podaDurableAppend(fsApi: PodaDurableFs, file: string, line: string): void {
	const fd = fsApi.openSync(file, "a+");
	try {
		const size = fsApi.fstatSync(fd).size;
		let text = line + "\n";
		if (size > 0) {
			const last = Buffer.alloc(1);
			fsApi.readSync(fd, last, 0, 1, size - 1);
			if (last[0] !== 10) text = "\n" + text;
		}
		const bytes = Buffer.from(text, "utf8");
		let written = 0;
		while (written < bytes.length) {
			const n = fsApi.writeSync(fd, bytes, written, bytes.length - written);
			if (!(n > 0)) throw new Error(`durable append made no progress on ${file} (${written}/${bytes.length} bytes)`);
			written += n;
		}
		fsApi.fsyncSync(fd);
	} finally {
		fsApi.closeSync(fd);
	}
}
