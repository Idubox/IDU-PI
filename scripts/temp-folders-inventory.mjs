// Which folders the tests of earlier versions left in the temporary folder, and which of them could be removed.
// Usage: node scripts/temp-folders-inventory.mjs [--days 2] [--temp <folder>] [--out <file.json>]
//
// IT ONLY LOOKS: there is no code here that removes anything. The list it writes is what a later step, authorised apart, would take.
// A folder is chosen only when all of this is true:
//   1. it is a real folder (not a link) directly inside the temporary folder;
//   2. its name is a beginning written in the tests of this repository plus the six characters that Node adds;
//   3. that beginning is not written in the program (src/ or scripts/): a session of PODA may be using it;
//   4. nothing in it, at any depth, was written in the last --days days;
//   5. no process that is open names it in its command line.
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const option = (name, fallback, argv = process.argv) => {
	const at = argv.indexOf(`--${name}`);
	return at >= 0 ? argv[at + 1] : fallback;
};
export const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The beginnings of names written in a folder of code: whole ones, and the ones that a template goes on. */
export function beginningsIn(folder, repoDir = repo) {
	const whole = new Set();
	const open = new Set();
	for (const entry of readdirSync(join(repoDir, folder), { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !/\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/.test(entry.name) || entry.name === "temp-folders-inventory.mjs") continue;
		let code = "";
		try {
			code = readFileSync(join(entry.parentPath ?? entry.path, entry.name), "utf8");
		} catch {
			continue;
		}
		for (const [, text, end] of code.matchAll(/["'`]((?:idu|poda)-[A-Za-z0-9._-]*)(["'`]|\$\{)/g)) (end === "${" ? open : whole).add(text);
	}
	return { whole, open: [...open] };
}

/** The beginnings of the tests and of the program, read from the repository. */
export function rulesOf(repoDir = repo) {
	const inTests = beginningsIn("test", repoDir);
	// The home of each run of the tests, made by scripts/run-tests-isolated.mjs until December 2026: now it goes inside `idu-test-run-`.
	inTests.whole.add("idu-test-home-");
	const inProgram = ["src", "scripts"].map((folder) => beginningsIn(folder, repoDir));
	return { inTests, inProgram };
}

export const writtenByTests = ({ whole, open }, family) => whole.has(family) || open.some((text) => text.length >= 8 && family.startsWith(text));
// A beginning of 8 or more characters also protects names that concatenate something after it, as in 'poda-observer-' + name.
export const writtenByProgram = ({ whole, open }, family) => whole.has(family) || [...open, ...whole].some((text) => text.length >= 8 && family.startsWith(text));

/** Command lines of what is open now, to leave alone what one of them names. Without them nothing is chosen. */
export function openCommands() {
	try {
		if (process.platform === "win32") return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"], { encoding: "utf8", maxBuffer: 64 << 20, windowsHide: true });
		return execFileSync("ps", ["-eo", "args"], { encoding: "utf8", maxBuffer: 64 << 20 });
	} catch {
		return null;
	}
}

export const namesFolder = (text, name) => text !== null && text.toLowerCase().includes(name.toLowerCase());

export const familyOf = (name) => /^(.*[-_.])[A-Za-z0-9]{6}$/.exec(name)?.[1] ?? null;

export function measure(folder, { maxDepth = Infinity, maxEntries = Infinity, includeBirthtime = true } = {}) {
	const found = { bytes: 0, files: 0, links: 0, unreadable: 0, newest: 0, truncated: false, entries: 0 };
	const pending = [{ path: folder, depth: 0 }];
	while (pending.length > 0) {
		const { path, depth } = pending.pop();
		try {
			const stat = lstatSync(path);
			if (stat.isSymbolicLink()) {
				found.links += 1;
				continue;
			}
			found.newest = Math.max(found.newest, stat.mtimeMs, includeBirthtime ? stat.birthtimeMs : 0);
			if (stat.isDirectory()) {
				const names = readdirSync(path);
				if (depth >= maxDepth) {
					if (names.length > 0) found.truncated = true;
					continue;
				}
				for (const name of names) {
					found.entries += 1;
					if (found.entries > maxEntries) {
						found.truncated = true;
						break;
					}
					pending.push({ path: join(path, name), depth: depth + 1 });
				}
			} else {
				found.files += 1;
				found.bytes += stat.size;
			}
		} catch {
			found.unreadable += 1;
		}
		if (found.truncated) break;
	}
	return found;
}

function main() {
	const temp = realpathSync.native(option("temp", tmpdir()));
	const days = Number(option("days", "2"));
	if (!Number.isFinite(days) || days < 1) throw new Error("--days must be 1 or more");
	const limit = Date.now() - days * 86_400_000;
	const { inTests, inProgram } = rulesOf();
	const commands = openCommands();
	const reasonFor = (entryName, family, size) =>
		!family
			? "kept: its name does not end as Node ends them"
			: inProgram.some((code) => writtenByProgram(code, family))
				? "kept: the program also makes folders with this name"
				: !writtenByTests(inTests, family)
					? "kept: its origin is not in the tests of today"
					: size.unreadable > 0
						? "kept: something in it could not be read"
						: size.newest >= limit
							? `kept: written in the last ${days} days`
							: commands === null
								? "kept: the open processes could not be read"
								: namesFolder(commands, entryName)
									? "kept: an open process names it"
									: "could be removed";
	const families = new Map();
	const reasons = new Map();
	const ages = new Map();
	const tally = (map, key, bytes) => {
		const row = map.get(key) ?? { folders: 0, bytes: 0 };
		map.set(key, { folders: row.folders + 1, bytes: row.bytes + bytes });
	};
	const untally = (map, key, bytes) => {
		const row = map.get(key);
		if (!row) return;
		if (row.folders <= 1) map.delete(key);
		else map.set(key, { folders: row.folders - 1, bytes: row.bytes - bytes });
	};
	const candidates = [];
	let looked = 0;
	for (const entry of readdirSync(temp, { withFileTypes: true })) {
		if (!/^(?:idu|poda)-/.test(entry.name) || !entry.isDirectory()) continue;
		looked += 1;
		const path = join(temp, entry.name);
		const size = measure(path);
		const family = familyOf(entry.name);
		const why = reasonFor(entry.name, family, size);
		tally(reasons, why, size.bytes);
		tally(ages, new Date(size.newest).toISOString().slice(0, 10), size.bytes);
		tally(families, `${family ?? entry.name} · ${why}`, size.bytes);
		if (why === "could be removed") candidates.push({ name: entry.name, family, size, why });
		if (looked % 5_000 === 0) console.error(`looked at ${looked}`);
	}

	/** Before choosing, look again: the scan takes minutes, and a folder may have been written or opened meanwhile. */
	const chosen = [];
	const finalCommands = openCommands();
	const finalLimit = Date.now() - days * 86_400_000;
	for (const candidate of candidates) {
		let why = null;
		let again = candidate.size;
		const path = join(temp, candidate.name);
		try {
			const root = lstatSync(path);
			if (!root.isDirectory() || root.isSymbolicLink()) why = "kept: it is no longer a plain folder";
			else {
				again = measure(path);
				if (again.unreadable > 0) why = "kept: something in it could not be read";
				else if (again.newest >= finalLimit) why = `kept: written in the last ${days} days`;
				else if (finalCommands === null) why = "kept: the open processes could not be read";
				else if (namesFolder(finalCommands, candidate.name)) why = "kept: an open process names it";
			}
		} catch {
			why = "kept: it could not be read at the end";
		}
		if (why) {
			untally(reasons, candidate.why, candidate.size.bytes);
			untally(ages, new Date(candidate.size.newest).toISOString().slice(0, 10), candidate.size.bytes);
			untally(families, `${candidate.family ?? candidate.name} · ${candidate.why}`, candidate.size.bytes);
			tally(reasons, why, again.bytes);
			tally(ages, new Date(again.newest).toISOString().slice(0, 10), again.bytes);
			tally(families, `${candidate.family ?? candidate.name} · ${why}`, again.bytes);
		} else chosen.push({ name: candidate.name, bytes: again.bytes, files: again.files, links: again.links, newest: new Date(again.newest).toISOString() });
	}
	const rows = (map, by = (a, b) => b.bytes - a.bytes) => [...map].map(([what, row]) => ({ what, folders: row.folders, MB: Math.round((row.bytes / 1_048_576) * 100) / 100, bytes: row.bytes })).sort(by);
	const report = {
		simulation: true,
		at: new Date().toISOString(),
		temp,
		days,
		looked,
		couldBeRemoved: { folders: chosen.length, MB: Math.round(chosen.reduce((total, one) => total + one.bytes, 0) / 10_485.76) / 100, withLinksInside: chosen.filter((one) => one.links > 0).length },
		byReason: rows(reasons),
		byLastWrite: rows(ages, (a, b) => a.what.localeCompare(b.what)),
		byFamily: rows(families),
	};
	const out = option("out", null);
	if (out) writeFileSync(out, `${JSON.stringify({ ...report, chosen }, null, "\t")}\n`);
	console.log(JSON.stringify({ ...report, byFamily: report.byFamily.slice(0, 40) }, null, 1));
	console.log("Simulation: nothing was removed.");
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
const own = resolve(fileURLToPath(import.meta.url));
if (invoked && (process.platform === "win32" ? invoked.toLowerCase() === own.toLowerCase() : invoked === own)) main();
