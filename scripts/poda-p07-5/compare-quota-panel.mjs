#!/usr/bin/env node
/**
 * Does the CommandCode usage panel show what was used or what is left? It compares
 * the figures that the operator typed with one reading of the same account.
 *
 * The reading is one GET that generates nothing. The key comes only from stdin and
 * only figures are printed or written. Use compare-quota-panel.ps1. Build first.
 *
 *   ... --rehearse                                fictitious account, no network
 *   ... --read-account --panel 5h=45,week=21,month=57 --observed-at <ISO> [--plan-monthly-credits <credits>] --output <new file>
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ENDPOINT = "https://api.commandcode.ai/alpha/billing/credits";
const MAX_SECONDS_APART = 120;
const option = (name) => {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : undefined;
};

async function readAccount(key) {
	const response = await fetch(ENDPOINT, {
		headers: { Authorization: `Bearer ${key}` },
		redirect: "error",
		signal: AbortSignal.timeout(15_000),
	});
	// The body of an error is not shown: it could repeat something private.
	if (!response.ok) throw new Error(`the account answered HTTP ${response.status}; nothing was compared`);
	const body = await response.text();
	try {
		return JSON.parse(body);
	} catch {
		throw new Error("the account did not answer JSON; nothing was compared");
	}
}

try {
	const rehearse = process.argv.includes("--rehearse");
	if (rehearse === process.argv.includes("--read-account")) throw new Error("choose --rehearse or --read-account");
	const { comparePodaPanelWithReading, podaRawReadingFromCommandCode } = await import(
		new URL("../../dist/src/poda/survival/quota-panel-comparison.js", import.meta.url).href
	);
	const { isPodaTime } = await import(new URL("../../dist/src/poda/survival/survival-ledger.js", import.meta.url).href);
	const windows = (option("--panel") ?? (rehearse ? "5h=45,week=21,month=57" : "")).split(",").map((part) => {
		const [id, pct] = part.split("=");
		if (!["5h", "week", "month"].includes(id) || !/^\d+(\.\d+)?$/.test(pct ?? "")) throw new Error("--panel must be like 5h=45,week=21,month=57");
		return { id, pct: Number(pct) };
	});
	const pool = option("--plan-monthly-credits");
	if (pool !== undefined && !(Number(pool) > 0)) throw new Error("--plan-monthly-credits must be the credits that the plan includes each month");
	const output = option("--output");
	if (!rehearse && !output) throw new Error("--output is required");
	const observedAt = option("--observed-at") ?? (rehearse ? new Date().toISOString() : undefined);
	if (!observedAt) throw new Error("--observed-at is required");
	// Everything is checked before the account is read.
	if (!isPodaTime(observedAt)) throw new Error("--observed-at needs a complete date with its zone");
	if (windows.some(({ pct }) => pct > 100)) throw new Error("--panel has a figure above 100");
	if (output && existsSync(output)) throw new Error(`--output must be a new file: ${output}`);
	if (output && !existsSync(dirname(resolve(output)))) throw new Error(`--output needs a folder that exists: ${output}`);
	if (Math.abs(Date.now() - Date.parse(observedAt)) / 1000 > MAX_SECONDS_APART) throw new Error("the panel figures are too old: refresh it and start again");

	let payload;
	if (rehearse) {
		payload = {
			credits: { monthlyCredits: 30, purchasedCredits: 0, freeCredits: 0 },
			windowLimits: { fiveHour: { used: 6.3, cap: 14 }, weekly: { used: 7.4, cap: 35, resetAt: Date.now() + 3 * 86_400_000 } },
		};
	} else {
		const key = readFileSync(0, "utf8").split(/\r?\n/)[0].replace(/^\uFEFF/, "").trim();
		if (!key) throw new Error("the credential was not supplied on stdin");
		payload = await readAccount(key);
	}
	const result = {
		evidence: rehearse ? "fictitious" : "real_account_reading",
		generatedContent: false,
		...comparePodaPanelWithReading({
			reading: podaRawReadingFromCommandCode(payload, new Date().toISOString()),
			panel: { observedAt, windows },
			maxSecondsApart: MAX_SECONDS_APART,
			planMonthlyCredits: pool === undefined ? null : Number(pool),
		}),
	};
	const text = `${JSON.stringify(result, null, 2)}\n`;
	if (output) writeFileSync(output, text, { flag: "wx" });
	process.stdout.write(text);
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
}
