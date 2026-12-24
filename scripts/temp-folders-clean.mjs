// Cleans the old temporary folders that this project's tests/tools left behind.
// Usage: node scripts/temp-folders-clean.mjs [--days 2] [--temp <folder>] [--home <folder>] [--out <file.json>]
//        node scripts/temp-folders-clean.mjs --apply ...
//
// By default it only simulates: nothing is deleted. With --apply it deletes, after refusing if PODA, idu-pi
// or any of their agents is running. There is no --force. No symlink or junction is ever followed.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { familyOf, measure, namesFolder, openCommands, option, repo, rulesOf, writtenByProgram, writtenByTests } from "./temp-folders-inventory.mjs";

const TRASH_RE = /^poda-trash-\d{10,}-[a-f0-9]{6,}$/i;
// A folder renamed to poda-trash-… is only ours if it carries this mark, written before the rename. A user's folder
// with a matching name but without the mark is never deleted.
const TRASH_MARK = ".poda-trash-mark";
const TRASH_MARK_CONTENT = "poda-trash-v1\n";
const SCAN = { maxDepth: 8, maxEntries: 20_000 };
const roundMB = (bytes) => Math.round((bytes / 1_048_576) * 100) / 100;

/** Live processes with pid, start time and command line. Read-only. */
function readProcesses() {
	const now = Date.now();
	try {
		if (process.platform === "win32") {
			const command =
				"[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,@{n='Start';e={ if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null } }},CommandLine | ConvertTo-Json -Compress";
			const text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", maxBuffer: 64 << 20, windowsHide: true });
			const parsed = JSON.parse(text.trim() || "[]");
			const list = Array.isArray(parsed) ? parsed : [parsed];
			return list
				.map((one) => ({
					pid: Number(one.ProcessId),
					startMs: typeof one.Start === "string" && one.Start ? Date.parse(one.Start) : null,
					command: typeof one.CommandLine === "string" ? one.CommandLine : "",
				}))
				.filter((one) => Number.isInteger(one.pid) && one.pid > 0);
		}
		const text = execFileSync("ps", ["-eo", "pid=,etimes=,args="], { encoding: "utf8", maxBuffer: 64 << 20 });
		return text
			.split(/\r?\n/)
			.map((line) => {
				const found = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
				if (!found) return null;
				return { pid: Number(found[1]), startMs: now - Number(found[2]) * 1000, command: found[3] };
			})
			.filter(Boolean);
	} catch {
		return null;
	}
}

function alivePid(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === "EPERM";
	}
}

/** Looks at the ways this project detects a live run. Never writes and never kills. */
function detectLive(home, repoDir, processes) {
	const found = [];
	const processByPid = new Map((processes ?? []).map((one) => [one.pid, one]));
	const matchesStart = (proc, expectedIso) => {
		if (!proc) return false;
		const expected = typeof expectedIso === "string" ? Date.parse(expectedIso) : NaN;
		if (proc.startMs == null || !Number.isFinite(expected)) return true;
		return proc.startMs >= expected - 10 * 60_000 && proc.startMs <= expected + 10 * 60_000;
	};
	const pidLive = (pid, expectedIso) => {
		if (!Number.isInteger(pid) || pid <= 0) return false;
		if (processes === null) return alivePid(pid);
		const proc = processByPid.get(pid);
		return proc ? matchesStart(proc, expectedIso) : false;
	};

	// PODA's open screen writes a config named after its pid under runtime/poda-terminal.
	const terminalDir = join(home, "runtime", "poda-terminal");
	try {
		for (const name of readdirSync(terminalDir)) {
			if (!/^mcp-idu-do-.*\.json$/i.test(name)) continue;
			const path = join(terminalDir, name);
			let info;
			try {
				info = lstatSync(path);
			} catch {
				continue;
			}
			if (!info.isFile()) continue;
			let pid = Number(/^mcp-idu-do-(\d+)(?:-|\.)/.exec(name)?.[1] ?? 0);
			let text = "";
			try {
				text = readFileSync(path, "utf8");
			} catch {
				continue;
			}
			if (!pid) pid = Number(/"PODA_DO_OWNER"\s*:\s*"(\d+)"/.exec(text)?.[1] ?? 0);
			if (pid > 0) {
				const proc = processByPid.get(pid);
				if (processes === null) {
					if (alivePid(pid)) found.push(`PODA abierto (pantalla pid ${pid})`);
				} else if (proc && (proc.startMs == null || proc.startMs <= info.mtimeMs + 10 * 60_000)) {
					found.push(`PODA abierto (pantalla pid ${pid})`);
				}
			} else if (Date.now() - info.mtimeMs < 24 * 60 * 60 * 1000) {
				found.push(`PODA abierto (configuración reciente ${name})`);
			}
		}
	} catch {
		// No folder means no PODA screen was opened here.
	}

	// Run records that still say running/pending, with a live pid close to their start time.
	const sessionsDir = join(home, "sessions");
	try {
		for (const name of readdirSync(sessionsDir)) {
			if (!name.endsWith(".json")) continue;
			const path = join(sessionsDir, name);
			let record;
			try {
				record = JSON.parse(readFileSync(path, "utf8"));
			} catch {
				continue;
			}
			if (!record || typeof record !== "object" || (record.status !== "running" && record.status !== "pending")) continue;
			const pids = [
				{ pid: record.runnerPid, start: record.runnerPidStartedAt ?? record.startedAt },
				{ pid: record.pid, start: record.pidStartedAt ?? record.startedAt },
			].filter((one) => Number.isInteger(one.pid) && one.pid > 0);
			let active = false;
			let livePid = 0;
			if (pids.length > 0) {
				for (const one of pids) {
					if (pidLive(one.pid, one.start)) {
						active = true;
						livePid = one.pid;
						break;
					}
				}
			} else {
				const started = Date.parse(record.startedAt);
				if (!Number.isFinite(started) || Date.now() - started < 24 * 60 * 60 * 1000) active = true;
			}
			if (active) found.push(`ejecución en marcha: ${name}${livePid ? ` (pid ${livePid})` : " (sin pid reciente)"}`);
		}
	} catch {
		// No sessions folder means no recorded run.
	}

	// Processes whose command line mentions this repo's dist/src.
	const needle = `${resolve(repoDir).replace(/\\/g, "/").toLowerCase()}/dist/src`;
	for (const proc of processes ?? []) {
		if (proc.pid === process.pid) continue;
		const command = (proc.command ?? "").replace(/\\/g, "/").toLowerCase();
		if (command.includes(needle)) {
			const short = proc.command.length > 160 ? `${proc.command.slice(0, 157)}…` : proc.command;
			found.push(`proceso del proyecto en marcha: pid ${proc.pid} (${short})`);
		}
	}
	return [...new Set(found)];
}

const SUSPICIOUS_NAMES = [
	/^\.git$/i,
	/^\.env(?:\..*)?$/i,
	/^\.ssh$/i,
	/^\.aws$/i,
	/^\.gnupg$/i,
	/^\.npmrc$/i,
	/^\.netrc$/i,
	/^\.pgpass$/i,
	/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
	/^(?:credentials?)(?:\.json)?$/i,
	/^secrets?(?:\.json)?$/i,
	/^auth\.json$/i,
	/^(?:tokens?|cookies?)\.json$/i,
	/^sessions?$/i,
	/^session\.json$/i,
	/\.session$/i,
	/^cookies(?:\.sqlite)?$/i,
	/^login data$/i,
	/^local state$/i,
	/^\.claude$/i,
	/^\.codex$/i,
	/^\.opencode$/i,
	/\.(?:pem|p12|pfx)$/i,
	/\.key$/i,
];

function gitReason(path, info) {
	if (info.isSymbolicLink() || info.isFile()) return "contiene .git (datos del usuario)";
	let commits = false;
	try {
		const packed = readFileSync(join(path, "packed-refs"), "utf8");
		if (/^[0-9a-f]{40,64}\s/m.test(packed)) commits = true;
	} catch {
		// No packed refs.
	}
	if (!commits) {
		try {
			for (const entry of readdirSync(join(path, "refs"), { recursive: true, withFileTypes: true })) {
				if (!entry.isFile()) continue;
				const value = readFileSync(join(entry.parentPath ?? entry.path, entry.name), "utf8").trim();
				if (/^[0-9a-f]{40,64}$/.test(value) || value.startsWith("ref:")) commits = true;
			}
		} catch {
			// No refs folder.
		}
	}
	if (!commits) {
		try {
			for (const dir of readdirSync(join(path, "objects"), { withFileTypes: true })) {
				if (!dir.isDirectory() || !/^[0-9a-f]{2}$/.test(dir.name)) continue;
				if (readdirSync(join(path, "objects", dir.name)).length > 0) commits = true;
			}
		} catch {
			// No objects folder.
		}
	}
	if (!commits) {
		try {
			if (readdirSync(join(path, "objects", "pack")).some((name) => name.endsWith(".pack"))) commits = true;
		} catch {
			// No packs.
		}
	}
	return commits ? "contiene .git con commits (datos del usuario)" : "contiene .git (datos del usuario)";
}

/** Bounded look for credentials, sessions or a git repository. Never follows a link. */
function inspectUserData(folder, { maxDepth = SCAN.maxDepth, maxEntries = SCAN.maxEntries } = {}) {
	let visited = 0;
	const pending = [{ path: folder, depth: 0 }];
	while (pending.length > 0) {
		const { path, depth } = pending.pop();
		let names;
		try {
			names = readdirSync(path);
		} catch {
			return { unreadable: true };
		}
		if (depth >= maxDepth) {
			if (names.length > 0) return { truncated: true };
			continue;
		}
		for (const name of names) {
			visited += 1;
			if (visited > maxEntries) return { truncated: true };
			const child = join(path, name);
			let info;
			try {
				info = lstatSync(child);
			} catch {
				return { unreadable: true };
			}
			if (SUSPICIOUS_NAMES.some((pattern) => pattern.test(name))) {
				if (name.toLowerCase() === ".git") return { reason: gitReason(child, info) };
				if (info.isDirectory()) {
					try {
						if (readdirSync(child).length === 0) continue;
					} catch {
						return { unreadable: true };
					}
				}
				return { reason: `contiene datos de usuario o sesión (${name})` };
			}
			if (info.isSymbolicLink()) continue;
			if (info.isDirectory()) pending.push({ path: child, depth: depth + 1 });
		}
	}
	return {};
}

/** True when the folder carries PODA's own mark proving the cleaner created it. Never follows a link. */
function hasTrashMark(path) {
	try {
		const mark = join(path, TRASH_MARK);
		const info = lstatSync(mark);
		if (!info.isFile() || info.isSymbolicLink()) return false;
		return readFileSync(mark, "utf8") === TRASH_MARK_CONTENT;
	} catch {
		return false;
	}
}

/** Removes one entry without ever following a symlink or junction. Leaves locked files where they are. */
function removeNoFollow(path, shouldStop = () => false, keepLast = null) {
	let info;
	try {
		info = lstatSync(path);
	} catch (err) {
		if (err?.code === "ENOENT") return { ok: true, bytes: 0 };
		return { ok: false, code: err?.code ?? "ERROR", bytes: 0 };
	}
	if (shouldStop()) return { ok: false, code: "INTERRUMPIDO", bytes: 0 };
	if (info.isSymbolicLink()) {
		try {
			unlinkSync(path);
			return { ok: true, bytes: 0 };
		} catch {
			try {
				rmdirSync(path);
				return { ok: true, bytes: 0 };
			} catch (err) {
				return { ok: false, code: err?.code ?? "ERROR", bytes: 0 };
			}
		}
	}
	if (info.isDirectory()) {
		let names;
		try {
			names = readdirSync(path);
		} catch (err) {
			return { ok: false, code: err?.code ?? "ERROR", bytes: 0 };
		}
		// The ownership mark goes last: if a locked file stops the deletion, the leftover keeps its mark for the next run.
		if (keepLast && names.includes(keepLast)) names.splice(names.indexOf(keepLast), 1), names.push(keepLast);
		let bytes = 0;
		for (const name of names) {
			if (shouldStop()) return { ok: false, code: "INTERRUMPIDO", bytes };
			const removed = removeNoFollow(join(path, name), shouldStop, keepLast);
			bytes += removed.bytes ?? 0;
			if (!removed.ok) return { ok: false, code: removed.code, bytes };
		}
		try {
			rmdirSync(path);
			return { ok: true, bytes };
		} catch (err) {
			return { ok: false, code: err?.code ?? "ERROR", bytes };
		}
	}
	try {
		unlinkSync(path);
		return { ok: true, bytes: info.size ?? 0 };
	} catch (err) {
		if (err?.code === "EPERM" || err?.code === "EACCES") {
			try {
				chmodSync(path, 0o666);
				unlinkSync(path);
				return { ok: true, bytes: info.size ?? 0 };
			} catch (again) {
				return { ok: false, code: again?.code ?? err?.code ?? "ERROR", bytes: 0 };
			}
		}
		return { ok: false, code: err?.code ?? "ERROR", bytes: 0 };
	}
}

function main() {
	const apply = process.argv.includes("--apply");
	const days = Number(option("days", "2"));
	if (!Number.isFinite(days) || days < 1) throw new Error("--days debe ser 1 o más");
	const temp = realpathSync.native(option("temp", tmpdir()));
	const home = resolve(option("home", process.env.IDU_HOME?.trim() || join(homedir(), ".idu")));
	const out = option("out", null);
	const rules = rulesOf(repo);
	const startedAt = Date.now();
	const reasons = new Map();
	const errors = [];
	const leftovers = [];
	const removed = [];
	const wouldRemove = [];
	let looked = 0;
	let candidateCount = 0;
	let candidateBytes = 0;
	let candidateLinks = 0;
	let deletedCount = 0;
	let deletedBytes = 0;
	let trashRecovered = 0;
	let keptCount = 0;
	let stopping = false;
	let liveMidRun = null;
	let processes = null;
	let commands = null;
	let processesAt = 0;

	const tally = (reason, bytes) => {
		const row = reasons.get(reason) ?? { folders: 0, bytes: 0 };
		reasons.set(reason, { folders: row.folders + 1, bytes: row.bytes + bytes });
	};
	const refreshProcesses = (force = false) => {
		if (!force && processes !== null && Date.now() - processesAt < 10_000) return;
		processes = readProcesses();
		commands = processes ? processes.map((one) => one.command ?? "").join("\n") : openCommands();
		processesAt = Date.now();
	};
	const liveMessage = (lines) => {
		console.error("No se borró nada.");
		console.error("PODA o idu-pi está en marcha:");
		for (const line of lines) console.error(`  - ${line}`);
		console.error("Cierra PODA y todos sus agentes y vuelve a ejecutar el comando.");
	};

	process.on("SIGINT", () => {
		if (stopping) {
			console.error("Saliendo a la fuerza.");
			process.exit(130);
		}
		stopping = true;
		console.error("Deteniendo… (Ctrl+C otra vez para salir a la fuerza)");
	});

	if (apply) {
		refreshProcesses(true);
		if (processes === null) {
			console.error("No se pudieron leer los procesos abiertos; no se borró nada. Vuelve a intentarlo cuando puedas leerlos.");
			process.exitCode = 1;
			return;
		}
		const live = detectLive(home, repo, processes);
		if (live.length > 0) {
			liveMessage(live);
			process.exitCode = 2;
			return;
		}
	} else {
		refreshProcesses(true);
	}

	let lastProgress = Date.now();
	const progress = (force = false) => {
		if (!force && Date.now() - lastProgress < 4_000) return;
		lastProgress = Date.now();
		const seconds = Math.round((Date.now() - startedAt) / 1000);
		if (apply) console.error(`borrando (${seconds} s): revisadas ${looked}, borradas ${deletedCount}, quedan ${keptCount}, errores ${errors.length}`);
		else console.error(`simulando (${seconds} s): revisadas ${looked}, se podrían borrar ${candidateCount}, se quedan ${keptCount}, errores ${errors.length}`);
	};

	const evaluate = (name, path) => {
		let root;
		try {
			root = lstatSync(path);
		} catch {
			return { ok: false, reason: "no se pudo leer" };
		}
		if (!root.isDirectory() || root.isSymbolicLink()) return { ok: false, reason: "ya no es una carpeta normal" };
		const size = measure(path, { maxDepth: SCAN.maxDepth, maxEntries: SCAN.maxEntries, includeBirthtime: false });
		const family = familyOf(name);
		if (!family) return { ok: false, reason: "el nombre no termina como Node termina los suyos", size };
		if (rules.inProgram.some((code) => writtenByProgram(code, family))) return { ok: false, reason: "el programa también crea carpetas con este nombre", size };
		if (!writtenByTests(rules.inTests, family)) return { ok: false, reason: "su origen no está en las pruebas de hoy", size };
		if (size.unreadable > 0) return { ok: false, reason: "algo dentro no se pudo leer", size };
		if (size.truncated) return { ok: false, reason: "demasiado profundo o con demasiadas entradas para revisarlo", size };
		const suspect = inspectUserData(path, SCAN);
		if (suspect.unreadable) return { ok: false, reason: "algo dentro no se pudo leer", size };
		if (suspect.truncated) return { ok: false, reason: "demasiado profundo o con demasiadas entradas para revisarlo", size };
		if (suspect.reason) return { ok: false, reason: suspect.reason, size };
		if (size.newest >= Date.now() - days * 86_400_000) return { ok: false, reason: `escrita en los últimos ${days} días`, size };
		if (commands === null) return { ok: false, reason: "no se pudieron leer los procesos abiertos", size };
		if (namesFolder(commands, name)) return { ok: false, reason: "un proceso abierto la usa", size };
		return { ok: true, family, size };
	};

	const evaluateTrash = (name, path) => {
		let root;
		try {
			root = lstatSync(path);
		} catch {
			return { ok: false, reason: "no se pudo leer" };
		}
		if (!root.isDirectory() || root.isSymbolicLink()) return { ok: false, reason: "ya no es una carpeta normal" };
		const size = measure(path, { maxDepth: SCAN.maxDepth, maxEntries: SCAN.maxEntries, includeBirthtime: false });
		if (!hasTrashMark(path)) return { ok: false, reason: "parece poda-trash pero no tiene la marca de PODA", size };
		if (size.unreadable > 0) return { ok: false, reason: "algo dentro no se pudo leer", size };
		if (size.truncated) return { ok: false, reason: "demasiado profundo o con demasiadas entradas para revisarlo", size };
		const suspect = inspectUserData(path, SCAN);
		if (suspect.unreadable) return { ok: false, reason: "algo dentro no se pudo leer", size };
		if (suspect.truncated) return { ok: false, reason: "demasiado profundo o con demasiadas entradas para revisarlo", size };
		if (suspect.reason) return { ok: false, reason: suspect.reason, size };
		if (commands === null) return { ok: false, reason: "no se pudieron leer los procesos abiertos", size };
		if (namesFolder(commands, name)) return { ok: false, reason: "un proceso abierto la usa", size };
		return { ok: true, size };
	};

	const deleteNow = (name, path, size, isTrash) => {
		let root;
		try {
			root = lstatSync(path);
		} catch {
			tally("desapareció antes de borrarla", 0);
			keptCount += 1;
			return;
		}
		if (!root.isDirectory() || root.isSymbolicLink()) {
			tally("ya no es una carpeta normal", size.bytes);
			keptCount += 1;
			return;
		}
		const trashName = `poda-trash-${Date.now()}-${randomBytes(4).toString("hex")}`;
		const trashPath = join(temp, trashName);
		const markPath = join(path, TRASH_MARK);
		let createdMark = false;
		if (!hasTrashMark(path)) {
			try {
				writeFileSync(markPath, TRASH_MARK_CONTENT, { encoding: "utf8", flag: "wx" });
				createdMark = true;
			} catch (err) {
				const code = err?.code ?? "ERROR";
				tally(`no se pudo marcar para borrar (${code})`, size.bytes);
				keptCount += 1;
				errors.push({ name, phase: "mark", error: code });
				return;
			}
		}
		try {
			renameSync(path, trashPath);
		} catch (err) {
			if (createdMark) {
				try {
					unlinkSync(markPath);
				} catch {
					// The folder stays with an extra marker; it is still our candidate for a later run.
				}
			}
			const code = err?.code ?? "ERROR";
			const reason = `en uso o bloqueada (no se pudo renombrar: ${code})`;
			tally(reason, size.bytes);
			keptCount += 1;
			errors.push({ name, phase: "rename", error: code });
			return;
		}
		const result = removeNoFollow(trashPath, () => stopping, TRASH_MARK);
		deletedBytes += result.bytes ?? 0;
		if (result.ok) {
			deletedCount += 1;
			if (isTrash) trashRecovered += 1;
			removed.push({ name, bytes: size.bytes, files: size.files, links: size.links, newest: new Date(size.newest).toISOString(), trash: isTrash });
		} else {
			const code = result.code ?? "ERROR";
			leftovers.push({ name, trash: trashName, error: code });
			if (code !== "INTERRUMPIDO") errors.push({ name, phase: "delete", trash: trashName, error: code });
		}
	};

	const entries = readdirSync(temp, { withFileTypes: true });
	for (const entry of entries) {
		if (stopping) break;
		const isTrash = TRASH_RE.test(entry.name);
		if (!isTrash && !/^(?:idu|poda)-/.test(entry.name)) continue;
		if (!entry.isDirectory()) continue;
		looked += 1;
		const path = join(temp, entry.name);
		if (Date.now() - processesAt >= 10_000) {
			refreshProcesses(true);
			if (apply) {
				if (processes === null) {
					errors.push({ phase: "processes", error: "no se pudieron leer los procesos abiertos" });
					stopping = true;
					break;
				}
				const live = detectLive(home, repo, processes);
				if (live.length > 0) {
					liveMidRun = live;
					stopping = true;
					break;
				}
			}
		}
		const result = isTrash ? evaluateTrash(entry.name, path) : evaluate(entry.name, path);
		if (!result.ok) {
			tally(result.reason, result.size?.bytes ?? 0);
			keptCount += 1;
			progress();
			continue;
		}
		candidateCount += 1;
		candidateBytes += result.size.bytes;
		if (result.size.links > 0) candidateLinks += 1;
		if (!apply) {
			wouldRemove.push({
				name: entry.name,
				bytes: result.size.bytes,
				files: result.size.files,
				links: result.size.links,
				newest: new Date(result.size.newest).toISOString(),
				trash: isTrash,
			});
		} else {
			deleteNow(entry.name, path, result.size, isTrash);
			if (stopping) break;
		}
		progress();
	}
	progress(true);
	if (liveMidRun) {
		console.error("PODA o idu-pi empezó a ejecutarse; se detuvo el borrado.");
		for (const line of liveMidRun) console.error(`  - ${line}`);
	}

	const rows = [...reasons]
		.map(([what, row]) => ({ what, folders: row.folders, MB: roundMB(row.bytes), bytes: row.bytes }))
		.sort((a, b) => b.bytes - a.bytes);
	const report = {
		simulation: !apply,
		applied: apply,
		at: new Date().toISOString(),
		temp,
		home,
		days,
		looked,
		candidates: candidateCount,
		couldBeRemoved: { folders: candidateCount, MB: roundMB(candidateBytes), bytes: candidateBytes, withLinksInside: candidateLinks },
		deleted: { folders: deletedCount, MB: roundMB(deletedBytes), bytes: deletedBytes, trashRecovered },
		kept: keptCount,
		byReason: rows,
		errors,
		leftovers,
		interrupted: stopping && !liveMidRun,
		liveAtStop: liveMidRun,
		...(apply ? { removed } : { wouldRemove }),
	};
	if (out) {
		try {
			mkdirSync(dirname(resolve(out)), { recursive: true });
			writeFileSync(out, `${JSON.stringify(report, null, "\t")}\n`);
		} catch (err) {
			console.error(`No se pudo escribir ${out}: ${err?.message ?? err}`);
			process.exitCode = 1;
		}
	}

	console.log(apply ? "Resumen:" : "Resumen (simulación):");
	console.log(`  Carpetas revisadas: ${looked}`);
	if (apply) {
		console.log(`  Borradas: ${deletedCount} (${roundMB(deletedBytes)} MB liberados)${trashRecovered ? `, de ellas restos poda-trash recuperados: ${trashRecovered}` : ""}`);
	} else {
		console.log(`  Se podrían borrar: ${candidateCount} (${roundMB(candidateBytes)} MB)`);
	}
	if (rows.length > 0) {
		console.log("  Se quedan:");
		for (const row of rows) console.log(`    ${row.what}: ${row.folders} (${row.MB} MB)`);
	}
	console.log(`  Errores: ${errors.length}`);
	if (leftovers.length > 0) console.log(`  Restos poda-trash que quedaron para la próxima vez: ${leftovers.length}`);
	if (stopping && !liveMidRun) console.log("  Interrumpido: las carpetas que faltaban no se tocaron.");
	if (!apply) console.log("Simulación: no se borró nada.");
}

try {
	main();
} catch (err) {
	console.error(`Error: ${err?.message ?? err}`);
	process.exitCode = 1;
}
