import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OLD = new Date(Date.now() - 10 * 86_400_000);

interface Fake {
	readonly root: string;
	readonly temp: string;
	readonly home: string;
	readonly repo: string;
	readonly clean: string;
}

/** A fake temp folder and a fake repository with copies of the two scripts, isolated from live processes. */
function setup(t: TestContext): Fake {
	const root = mkdtempSync(join(tmpdir(), "poda-temp-clean-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
	const temp = join(root, "temp");
	const home = join(root, "home");
	const repo = join(root, "repo");
	for (const dir of [temp, home, join(repo, "scripts"), join(repo, "test"), join(repo, "src")]) mkdirSync(dir, { recursive: true });
	copyFileSync(join(REPO, "scripts", "temp-folders-inventory.mjs"), join(repo, "scripts", "temp-folders-inventory.mjs"));
	copyFileSync(join(REPO, "scripts", "temp-folders-clean.mjs"), join(repo, "scripts", "temp-folders-clean.mjs"));
	writeFileSync(join(repo, "test", "prefixes.ts"), 'const p = "idu-damaged-";\n');
	return { root, temp, home, repo, clean: join(repo, "scripts", "temp-folders-clean.mjs") };
}

function setOld(path: string, date: Date): void {
	const info = lstatSync(path);
	if (info.isSymbolicLink()) return;
	if (info.isDirectory()) for (const name of readdirSync(path)) setOld(join(path, name), date);
	utimesSync(path, date, date);
}

function folder(parent: string, name: string, files: Record<string, string> = {}, age: Date = OLD): string {
	const dir = join(parent, name);
	mkdirSync(dir, { recursive: true });
	for (const [relative, content] of Object.entries(files)) {
		const path = join(dir, relative);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
	setOld(dir, age);
	return dir;
}

function runClean(fake: Fake, args: string[] = []): ReturnType<typeof spawnSync> {
	return spawnSync(process.execPath, [fake.clean, "--temp", fake.temp, "--home", fake.home, "--days", "1", ...args], {
		encoding: "utf8",
		cwd: fake.repo,
		timeout: 90_000,
		windowsHide: true,
	});
}

function reportOf(fake: Fake): any {
	return JSON.parse(readFileSync(join(fake.root, "report.json"), "utf8"));
}

test("la simulación no borra nada y las carpetas recientes o de prefijo desconocido se quedan", (t) => {
	const fake = setup(t);
	const old = folder(fake.temp, "idu-damaged-AbCdEf", { "a.txt": "hola" });
	const recent = folder(fake.temp, "idu-damaged-ReCeNt", {}, new Date());
	const unknown = folder(fake.temp, "idu-desconocido-AbCdEf", {}, OLD);
	const result = runClean(fake, ["--out", join(fake.root, "report.json")]);
	assert.equal(result.status, 0, String(result.stderr));
	assert.match(String(result.stdout), /Simulación: no se borró nada/);
	const report = reportOf(fake);
	assert.equal(report.simulation, true);
	assert.equal(report.deleted.folders, 0);
	assert.equal(report.candidates, 1);
	assert.deepEqual(report.wouldRemove.map((one: any) => one.name), ["idu-damaged-AbCdEf"]);
	assert.equal(existsSync(old), true);
	assert.equal(existsSync(recent), true);
	assert.equal(existsSync(unknown), true);
	assert.deepEqual(readdirSync(fake.temp).filter((name) => name.startsWith("poda-trash-")), []);
	assert.ok(report.byReason.some((row: any) => /últimos 1 días/.test(row.what) && row.folders === 1));
	assert.ok(report.byReason.some((row: any) => /origen no está en las pruebas/.test(row.what) && row.folders === 1));
});

test("con --apply borra la carpeta vieja pero no un enlace ni su destino", (t) => {
	const fake = setup(t);
	const target = join(fake.root, "destino");
	mkdirSync(target);
	writeFileSync(join(target, "importante.txt"), "no tocar");
	const candidate = folder(fake.temp, "idu-damaged-LinkAb", { "b.txt": "borrar" });
	const link = join(candidate, "enlace");
	symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
	setOld(candidate, OLD);
	const result = runClean(fake, ["--apply", "--out", join(fake.root, "report.json")]);
	assert.equal(result.status, 0, String(result.stderr));
	assert.equal(existsSync(candidate), false);
	assert.equal(existsSync(target), true);
	assert.equal(readFileSync(join(target, "importante.txt"), "utf8"), "no tocar");
	assert.equal(reportOf(fake).deleted.folders, 1);
});

test("con --apply deja las carpetas recientes y las de prefijo desconocido", (t) => {
	const fake = setup(t);
	const old = folder(fake.temp, "idu-damaged-OldOne", {}, OLD);
	const recent = folder(fake.temp, "idu-damaged-ReCeNt", {}, new Date());
	const unknown = folder(fake.temp, "idu-desconocido-AbCdEf", {}, OLD);
	const result = runClean(fake, ["--apply"]);
	assert.equal(result.status, 0, String(result.stderr));
	assert.equal(existsSync(old), false);
	assert.equal(existsSync(recent), true);
	assert.equal(existsSync(unknown), true);
});

test("con --apply se niega si hay una ejecución o una pantalla de PODA en marcha", (t) => {
	const fake = setup(t);
	const candidate = folder(fake.temp, "idu-damaged-LiveRn", {}, OLD);
	mkdirSync(join(fake.home, "sessions"), { recursive: true });
	const now = new Date().toISOString();
	writeFileSync(
		join(fake.home, "sessions", "IDU-20261223120000-work-1-abcd.json"),
		JSON.stringify({ runId: "IDU-20261223120000-work-1-abcd", status: "running", pid: process.pid, runnerPid: process.pid, startedAt: now, pidStartedAt: now, runnerPidStartedAt: now }),
	);
	const terminal = join(fake.home, "runtime", "poda-terminal");
	mkdirSync(terminal, { recursive: true });
	writeFileSync(join(terminal, `mcp-idu-do-${process.pid}-abcdef123456.json`), JSON.stringify({ mcpServers: { "idu-pi": { env: { PODA_DO_OWNER: String(process.pid) } } } }));
	const result = runClean(fake, ["--apply"]);
	assert.notEqual(result.status, 0);
	assert.match(String(result.stderr), /Cierra PODA y todos sus agentes y vuelve a ejecutar el comando/);
	assert.equal(existsSync(candidate), true);
	assert.deepEqual(readdirSync(fake.temp).filter((name) => name.startsWith("poda-trash-")), []);
});

test("con --apply recupera un resto poda-trash con la marca de PODA de una ejecución interrumpida", (t) => {
	const fake = setup(t);
	const leftover = folder(fake.temp, "poda-trash-20261223000000-abc123", { ".poda-trash-mark": "poda-trash-v1\n", "x.txt": "resto" }, new Date());
	const result = runClean(fake, ["--apply", "--out", join(fake.root, "report.json")]);
	assert.equal(result.status, 0, String(result.stderr));
	assert.equal(existsSync(leftover), false);
	const report = reportOf(fake);
	assert.equal(report.deleted.folders, 1);
	assert.equal(report.deleted.trashRecovered, 1);
});

test("una carpeta poda-trash del usuario sin la marca de PODA no se borra nunca", (t) => {
	const fake = setup(t);
	const userTrash = folder(fake.temp, "poda-trash-20261223000000-abc123", { "notas.txt": "mía", ".poda-trash-mark": "otra cosa\n" }, OLD);
	const sim = runClean(fake, ["--out", join(fake.root, "report.json")]);
	assert.equal(sim.status, 0, String(sim.stderr));
	assert.equal(existsSync(userTrash), true);
	assert.equal(reportOf(fake).candidates, 0);
	assert.ok(reportOf(fake).byReason.some((row: any) => /no tiene la marca de PODA/u.test(row.what) && row.folders === 1));
	const applied = runClean(fake, ["--apply", "--out", join(fake.root, "report.json")]);
	assert.equal(applied.status, 0, String(applied.stderr));
	assert.equal(existsSync(userTrash), true);
	assert.equal(readFileSync(join(userTrash, "notas.txt"), "utf8"), "mía");
	assert.equal(reportOf(fake).deleted.folders, 0);
	assert.deepEqual(readdirSync(fake.temp).filter((name) => name.startsWith("poda-trash-")), ["poda-trash-20261223000000-abc123"]);
});

test("carpetas con nombre parecido de otro origen se quedan; una de prueba vieja con contenido desconocido sin datos sensibles se borra", (t) => {
	const fake = setup(t);
	const similar = folder(fake.temp, "poda-startup-AbCdEf", { "a.txt": "ajeno" }, OLD);
	const userTrashLike = folder(fake.temp, "poda-trash-notours-abc123", { "a.txt": "ajeno" }, OLD);
	const unknownContent = folder(fake.temp, "idu-damaged-UnKn0w", { "notes.txt": "texto cualquiera", "data.json": "{}" }, OLD);
	const result = runClean(fake, ["--apply", "--out", join(fake.root, "report.json")]);
	assert.equal(result.status, 0, String(result.stderr));
	assert.equal(existsSync(similar), true);
	assert.equal(existsSync(userTrashLike), true);
	assert.equal(existsSync(unknownContent), false);
	const report = reportOf(fake);
	assert.equal(report.deleted.folders, 1);
	assert.equal(report.deleted.trashRecovered, 0);
});

test("en Windows un archivo abierto deja la carpeta entera en su sitio", { skip: process.platform !== "win32" }, async (t) => {
	const fake = setup(t);
	const candidate = folder(fake.temp, "idu-damaged-OpenFi", { "abierto.txt": "sigue aquí" }, OLD);
	const locked = join(candidate, "abierto.txt");
	const script = "$f = [System.IO.File]::Open($env:LOCKFILE, 'Open', 'Read', 'None'); Write-Output 'locked'; Start-Sleep -Seconds 60";
	const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
		windowsHide: true,
		stdio: ["ignore", "pipe", "ignore"],
		env: { ...process.env, LOCKFILE: locked },
	});
	const killHolder = (): void => {
		try {
			holder.kill();
		} catch {
			// already gone
		}
	};
	t.after(killHolder);
	await new Promise<void>((done, fail) => {
		let out = "";
		const timer = setTimeout(() => fail(new Error("the locking PowerShell did not start")), 15_000);
		holder.stdout.on("data", (chunk) => {
			out += chunk;
			if (out.includes("locked")) {
				clearTimeout(timer);
				done();
			}
		});
		holder.on("error", fail);
		holder.on("exit", (code) => {
			if (!out.includes("locked")) {
				clearTimeout(timer);
				fail(new Error(`the locking PowerShell ended with ${code}`));
			}
		});
	});
	try {
		const result = runClean(fake, ["--apply", "--out", join(fake.root, "report.json")]);
		assert.equal(result.status, 0, String(result.stderr));
		assert.equal(existsSync(candidate), true);
		assert.equal(existsSync(locked), true);
		const report = reportOf(fake);
		assert.equal(report.deleted.folders, 0);
		assert.ok(report.errors.length >= 1);
		assert.ok(report.byReason.some((row: any) => /en uso o bloqueada/.test(row.what)));
		assert.deepEqual(readdirSync(fake.temp).filter((name) => name.startsWith("poda-trash-")), []);
		killHolder();
		if (holder.exitCode === null) await new Promise<void>((done) => holder.once("close", () => done()));
		assert.equal(readFileSync(locked, "utf8"), "sigue aquí");
	} finally {
		killHolder();
	}
});
