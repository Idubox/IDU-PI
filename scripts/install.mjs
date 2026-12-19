#!/usr/bin/env node
import { execFileSync, execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(
	readFileSync(join(packageRoot, "package.json"), "utf8"),
);
const args = parseArgs(process.argv.slice(2));

// Without corepack (Node 25+) the global pnpm would try to switch to the pinned
// `packageManager` version, which fails on Windows and rewrites pnpm-lock.yaml.
// This lets it run as-is; --frozen-lockfile still refuses any lockfile change.
// Mirrors PNPM_VERSION_SWITCH_OFF in src/update.ts.
const PNPM_VERSION_SWITCH_OFF = { pnpm_config_pm_on_fail: "ignore" };
const NO_PNPM_MESSAGE =
	"No encontré pnpm: Node 25+ ya no incluye corepack. Instalá pnpm con `npm install -g pnpm` y volvé a ejecutar este instalador.";

if (args.help) {
	console.log(formatHelp());
	process.exit(0);
}

const detection = detectInstallState();
const plan = buildPlan(detection);
console.log(formatInstaller(detection, plan));

if (args.dryRun) {
	console.log("");
	console.log("Dry-run: no escribí archivos ni ejecuté comandos.");
	process.exit(0);
}

if (!detection.node.found) {
	console.error("");
	console.error(
		"Node no está disponible. Instalá Node.js LTS desde https://nodejs.org/ y volvé a ejecutar este instalador.",
	);
	process.exit(1);
}

if (!pnpmRunner(detection)) {
	console.error("");
	console.error(NO_PNPM_MESSAGE);
	process.exit(1);
}

const approved = args.yes || (await askContinue());
if (!approved) {
	console.log("Cancelado. No escribí archivos ni ejecuté acciones.");
	process.exit(0);
}

await runInstaller(plan);

function parseArgs(argv) {
	const parsed = {
		yes: false,
		dryRun: false,
		noMcp: false,
		noProfiles: false,
		noSkills: false,
		noCore: false,
		noShim: false,
		openWizard: false,
		addPath: false,
		help: false,
	};
	for (const arg of argv) {
		if (arg === "--yes") parsed.yes = true;
		else if (arg === "--dry-run") parsed.dryRun = true;
		else if (arg === "--no-mcp") parsed.noMcp = true;
		else if (arg === "--no-profiles") parsed.noProfiles = true;
		else if (arg === "--no-skills") parsed.noSkills = true;
		else if (arg === "--no-core") parsed.noCore = true;
		else if (arg === "--no-shim") parsed.noShim = true;
		else if (arg === "--open-wizard") parsed.openWizard = true;
		else if (arg === "--add-path") parsed.addPath = true;
		else if (arg === "--help" || arg === "-h") parsed.help = true;
		else throw new Error(`Flag no reconocido: ${arg}`);
	}
	return parsed;
}

function formatHelp() {
	return [
		"Idu-pi secure bootstrap installer",
		"",
		"Uso:",
		"  node scripts/install.mjs [--yes] [--dry-run] [--no-mcp] [--no-profiles] [--no-skills] [--no-core] [--no-shim] [--open-wizard] [--add-path]",
		"",
		"Flags:",
		"  --yes          acepta confirmaciones del instalador; para PATH requiere --add-path",
		"  --dry-run      muestra plan, archivos y comandos sin escribir",
		"  --no-mcp       omite setup mcp-init",
		"  --no-profiles  omite setup profiles-init (~/.idu/profiles.json)",
		"  --no-skills    omite instalación/sincronización de skills en los harnesses locales",
		"  --no-core      omite el bloque core del orquestador en las instrucciones globales de cada CLI",
		"  --no-shim      omite shim local idu-pi",
		"  --open-wizard  al final muestra el estado (cli.js status): CLIs y perfiles detectados",
		"  --add-path     configura el PATH de usuario si falta el shim (sólo Windows); en POSIX imprime la línea a agregar",
		"  --help         muestra esta ayuda",
	].join("\n");
}

function detectInstallState() {
	const env = process.env;
	const mockTools = parseMockTools(env.IDU_PI_INSTALL_MOCK_TOOLS);
	const userHome = env.USERPROFILE || env.HOME || homedir();
	const iduHome = resolve(env.IDU_HOME?.trim() || join(userHome, ".idu"));
	const profilesPath = join(iduHome, "profiles.json");
	const agentDir = resolve(
		env.PI_CODING_AGENT_DIR?.trim() || join(userHome, ".pi", "agent"),
	);
	const shimDir = resolve(
		env.IDU_PI_INSTALL_SHIM_DIR?.trim() || defaultShimDir(userHome),
	);
	const corepack = detectTool("corepack", ["--version"], mockTools);
	const pathEntries = (env.PATH ?? env.Path ?? "")
		.split(delimiter)
		.map((entry) => normalizePath(entry))
		.filter(Boolean);
	return {
		version: packageJson.version ?? "unknown",
		packageRoot,
		userHome,
		iduHome,
		profilesPath,
		profilesPresent: existsSync(profilesPath),
		agentDir,
		mcpConfigPath: join(agentDir, "mcp.json"),
		shimDir,
		shimInPath: pathEntries.includes(normalizePath(shimDir)),
		node: detectTool("node", ["--version"], mockTools),
		git: detectTool("git", ["--version"], mockTools),
		corepack,
		pnpm: detectTool("corepack", ["pnpm", "--version"], mockTools, "pnpm"),
		// Only probed without corepack: run in this checkout, a bare `pnpm` would
		// otherwise try to switch to the pinned version and touch the lockfile.
		pnpmCli:
			corepack.found && !Object.hasOwn(mockTools, "pnpm-cli")
				? { found: false }
				: detectTool("pnpm", ["--version"], mockTools, "pnpm-cli", PNPM_VERSION_SWITCH_OFF),
		iduGlobal: detectIduGlobal(mockTools),
		iduframe: detectIduframe(userHome, env, mockTools),
		ffmpeg: detectFfmpegPresent(userHome, env, mockTools),
		blender: detectBlenderPresent(userHome, iduHome, env, mockTools),
		uvx: detectCommandPresent("uvx", mockTools, [join(userHome, ".local", "bin")]),
		engram: detectCommandPresent("engram", mockTools),
		mcpPresent: existsSync(join(agentDir, "mcp.json")),
	};
}

function detectFfmpegPresent(userHome, env, mocks) {
	if (Object.hasOwn(mocks, "ffmpeg")) {
		const value = mocks.ffmpeg;
		return value ? { found: true, version: typeof value === "string" ? value : "mocked" } : { found: false };
	}
	if (env.IDU_FFMPEG?.trim() && existsSync(env.IDU_FFMPEG.trim())) return { found: true };
	const extra =
		process.platform === "win32"
			? [
					join(userHome, "scoop", "apps", "ffmpeg", "current", "bin"),
					"C:\\ffmpeg\\bin",
					"C:\\ProgramData\\chocolatey\\bin",
				]
			: ["/usr/local/bin", "/opt/homebrew/bin"];
	if (process.platform === "win32") {
		const pkgsDir = join(env.LOCALAPPDATA || join(userHome, "AppData", "Local"), "Microsoft", "WinGet", "Packages");
		if (existsSync(pkgsDir)) {
			try {
				for (const pkg of readdirSync(pkgsDir).filter((d) => /ffmpeg/i.test(d))) {
					for (const sub of readdirSync(join(pkgsDir, pkg))) {
						extra.push(join(pkgsDir, pkg, sub, "bin"));
					}
				}
			} catch {
				// Ignore unreadable package cache directories.
			}
		}
	}
	return detectCommandPresent("ffmpeg", mocks, extra);
}

function detectCommandPresent(command, mocks, extraDirs = []) {
	if (Object.hasOwn(mocks, command)) {
		const value = mocks[command];
		return value ? { found: true, version: typeof value === "string" ? value : "mocked" } : { found: false };
	}
	const exe = process.platform === "win32" ? `${command}.exe` : command;
	for (const dir of extraDirs) {
		if (existsSync(join(dir, exe))) return { found: true };
	}
	const finder = process.platform === "win32" ? "where" : "which";
	try {
		const output = execFileSync(finder, [command], {
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return { found: Boolean(output) };
	} catch {
		return { found: false };
	}
}

function detectIduframe(userHome, env, mocks) {
	if (Object.hasOwn(mocks, "iduframe")) {
		const value = mocks.iduframe;
		return value ? { found: true, version: typeof value === "string" ? value : "mocked" } : { found: false };
	}
	const candidates = [
		env.IDUFRAME_CLI?.trim(),
		env.APPDATA ? join(env.APPDATA, "npm", "node_modules", "@wladimirfn", "iduframe", "src", "cli.mjs") : "",
		"/usr/local/lib/node_modules/@wladimirfn/iduframe/src/cli.mjs",
		"/usr/lib/node_modules/@wladimirfn/iduframe/src/cli.mjs",
		join(userHome, ".npm-global", "lib", "node_modules", "@wladimirfn", "iduframe", "src", "cli.mjs"),
	].filter(Boolean);
	if (candidates.some((p) => existsSync(p))) return { found: true };
	return detectCommandPresent("iduframe", mocks);
}

function detectBlenderPresent(userHome, iduHome, env, mocks) {
	if (Object.hasOwn(mocks, "blender")) {
		const value = mocks.blender;
		return value ? { found: true, version: typeof value === "string" ? value : "mocked" } : { found: false };
	}
	if (env.IDU_BLENDER?.trim() && existsSync(env.IDU_BLENDER.trim())) return { found: true };
	const extra = process.platform === "darwin" ? ["/Applications/Blender.app/Contents/MacOS"] : [];
	const iduTools = join(iduHome, "tools");
	if (existsSync(iduTools)) {
		try {
			for (const entry of readdirSync(iduTools).filter((d) => /^blender/i.test(d))) {
				extra.push(join(iduTools, entry));
			}
		} catch {
			// Ignore unreadable tools directory.
		}
	}
	if (process.platform === "win32") {
		for (const base of [
			env.ProgramFiles || "C:\\Program Files",
			join(env.LOCALAPPDATA || join(userHome, "AppData", "Local"), "Programs"),
		]) {
			const bf = join(base, "Blender Foundation");
			if (!existsSync(bf)) continue;
			try {
				for (const entry of readdirSync(bf).filter((d) => /^blender/i.test(d))) {
					extra.push(join(bf, entry));
				}
			} catch {
				// Ignore unreadable Blender folder.
			}
		}
	}
	return detectCommandPresent("blender", mocks, extra);
}

function parseMockTools(raw) {
	if (!raw) return {};
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

function detectTool(command, commandArgs, mocks, key = command, env = undefined) {
	if (Object.hasOwn(mocks, key)) {
		const value = mocks[key];
		if (value === false) return { found: false };
		return {
			found: true,
			version: typeof value === "string" ? value : "mocked",
		};
	}
	try {
		const output = runCapture(command, commandArgs, env).trim();
		return { found: true, version: output.split(/\r?\n/u)[0] };
	} catch {
		return { found: false };
	}
}

function detectIduGlobal(mocks) {
	if (Object.hasOwn(mocks, "idu-pi")) {
		return { found: Boolean(mocks["idu-pi"]) };
	}
	const command = process.platform === "win32" ? "where" : "which";
	try {
		const output = execFileSync(command, ["idu-pi"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return { found: Boolean(output), version: output.split(/\r?\n/u)[0] };
	} catch {
		return { found: false };
	}
}

/**
 * Where the local `idu-pi` launcher goes when IDU_PI_INSTALL_SHIM_DIR is unset.
 *
 * The Windows default predates Linux support and used to be applied on every
 * platform, so a Linux install dropped a Windows-shaped tree
 * (`$HOME/AppData/Local/...`) into the user's home. POSIX uses ~/.local/bin,
 * which Ubuntu's default ~/.profile already adds to PATH when it exists.
 */
function defaultShimDir(userHome) {
	if (process.platform === "win32") {
		return join(userHome, "AppData", "Local", "idu-pi", "bin");
	}
	return join(userHome, ".local", "bin");
}

/** Files the shim step writes on this platform. Mirrors installShim(). */
function shimPaths(shimDir) {
	if (process.platform === "win32") {
		return [
			join(shimDir, "idu-pi.cmd"),
			join(shimDir, "idu-pi.ps1"),
			join(shimDir, "idupi.cmd"),
			join(shimDir, "idupi.ps1"),
			join(shimDir, "poda.cmd"),
			join(shimDir, "poda.ps1"),
		];
	}
	return [join(shimDir, "idu-pi"), join(shimDir, "idupi"), join(shimDir, "poda")];
}

/** Single-quote for POSIX sh, so a path with spaces or quotes stays one word. */
function shQuote(value) {
	return `'${String(value).replace(/'/gu, `'\\''`)}'`;
}

/** corepack honours the pinned pnpm; without it (Node 25+), the pnpm on PATH. Mirrors resolvePnpm() in src/update.ts. */
function pnpmRunner(detection) {
	if (detection.corepack.found) {
		return { command: "corepack", prefix: ["pnpm"], env: undefined, pre: detection.pnpm.found ? [] : [["corepack", ["enable"]]] };
	}
	if (detection.pnpmCli.found) return { command: "pnpm", prefix: [], env: PNPM_VERSION_SWITCH_OFF, pre: [] };
	return null;
}

function buildPlan(detection) {
	const cliPath = join("dist", "src", "cli.js");
	// With no pnpm at all the plan still shows the bare-pnpm commands; the run stops before them.
	const pnpm = pnpmRunner(detection) ?? { command: "pnpm", prefix: [], env: PNPM_VERSION_SWITCH_OFF, pre: [] };
	const steps = [
		{
			name: "Instalar dependencias",
			preCommands: pnpm.pre,
			command: [
				pnpm.command,
				[...pnpm.prefix, "install", "--frozen-lockfile", "--ignore-scripts"],
				pnpm.env,
			],
			touches: [join(packageRoot, "node_modules")],
			enabled: true,
		},
		{
			name: "Compilar",
			command: [pnpm.command, [...pnpm.prefix, "build"], pnpm.env],
			touches: [join(packageRoot, "dist")],
			enabled: true,
		},
		{
			name: "Configurar MCP Pi",
			// Merges idu-pi into mcp.json with a backup; keeps an existing entry.
			command: ["node", [cliPath, "--", "setup", "mcp-init"]],
			touches: [detection.mcpConfigPath],
			enabled: !args.noMcp,
			skipReason: "MCP Pi: omitido por --no-mcp",
		},
		{
			name: "Inicializar perfiles por rol (26 agentes)",
			// Seeds ~/.idu/profiles.json with the 26-agent fleet only if absent.
			command: ["node", [cliPath, "--", "setup", "profiles-init"]],
			touches: [detection.profilesPath],
			enabled: !args.noProfiles,
			skipReason: "Perfiles por rol: omitido por --no-profiles",
		},
		{
			name: "Instalar skills de IDU-PI (incluyendo seguridad)",
			command: ["node", [join("scripts", "install-protocol-skill.mjs")]],
			touches: [
				join(packageRoot, ".agents", "skills"),
				join(packageRoot, ".pi", "skills"),
			],
			enabled: !args.noSkills,
			skipReason: "Skills IDU-PI: omitido por --no-skills",
		},
		{
			// Puts the <=1 KB orchestrator block at the top of each detected CLI's global
			// instruction file (backup first); a CLI that is not installed is skipped.
			name: "Instalar bloque core del orquestador en los CLIs detectados",
			command: ["node", [cliPath, "core", "install", "--target", "all"]],
			touches: ["~/.claude/CLAUDE.md, ~/.config/opencode/AGENTS.md, ~/.gemini/GEMINI.md, ~/.pi/agent/AGENTS.md, ~/.codex/AGENTS.md, ~/.qwen/QWEN.md, ~/.kimi/KIMI.md, ~/.commandcode/AGENTS.md, ~/.minimax/AGENTS.md (solo los CLIs instalados)"],
			enabled: !args.noCore,
			skipReason: "Bloque core: omitido por --no-core",
		},
		{
			name: "Crear shim idu-pi local",
			touches: shimPaths(detection.shimDir),
			enabled: !args.noShim,
			skipReason: "Shim idu-pi: omitido por --no-shim",
		},
		{
			// cli.js with no arguments starts the stdio MCP server and waits on stdin,
			// so this step runs `status` instead.
			name: "Mostrar estado",
			command: ["node", [cliPath, "status"]],
			touches: [],
			enabled: args.openWizard,
			skipReason: "Estado: omitido salvo --open-wizard",
		},
	];
	return steps;
}

function formatInstaller(detection, plan) {
	return [
		"IDU-PI",
		`version: ${detection.version}`,
		"",
		"Instalador seguro",
		"",
		"Detectado:",
		`- Node: ${formatTool(detection.node)}`,
		`- Git: ${formatTool(detection.git)}`,
		`- Corepack: ${formatTool(detection.corepack)}`,
		`- pnpm: ${formatTool(detection.corepack.found ? detection.pnpm : detection.pnpmCli)}`,
		...(pnpmRunner(detection) ? [] : [`  ${NO_PNPM_MESSAGE}`]),
		`- Pi agent dir: ${detection.agentDir}`,
		`- MCP config: ${detection.mcpPresent ? "present" : "missing"}`,
		`- Profiles (~/.idu): ${detection.profilesPresent ? "present" : "missing"}`,
		`- idu-pi global: ${detection.iduGlobal.found ? "present" : "missing"}`,
		`- shim PATH: ${detection.shimInPath ? "present" : "missing"}`,
		"",
		"Plan:",
		...plan.map(
			(step, index) =>
				`${index + 1}. ${step.name}${step.enabled ? "" : ` (${step.skipReason})`}`,
		),
		"",
		"Comandos que ejecutaría:",
		...plannedCommands(plan).map((line) => `- ${line}`),
		"",
		"Archivos/rutas que tocaría:",
		...plannedTouches(plan).map((line) => `- ${line}`),
		"",
		"Herramientas opcionales (no obligatorias para delegar código; ver README#dependencias-opcionales-por-capacidad):",
		`- iduframe (HyperFrames Studio): ${detection.iduframe.found ? "present" : "missing"} -> npm i -g @wladimirfn/iduframe`,
		`- ffmpeg (render/audio/motion gate): ${detection.ffmpeg.found ? "present" : "missing"} (winget install Gyan.FFmpeg | brew/apt install ffmpeg)`,
		`- blender + uvx (3D Cycles/MCP): blender=${detection.blender.found ? "present" : "missing"}, uvx=${detection.uvx.found ? "present" : "missing"} -> PYTHONUTF8=1 uvx mcp-for-blender install-addon`,
		`- engram (memoria compartida MCP): ${detection.engram.found ? "present" : "missing"}`,
		"- Extras según lane/tarea: Playwright + Chromium, Python 3.12 (manim + rough, numpy, Pillow), @remotion/cli, voicebox (127.0.0.1:17493), Lofi Live AI (127.0.0.1:5180)",
		"- Skills: 22 incluidas en skills-bundle/; SDD/RDD (gentle-ai), GSAP u otras de terceros van aparte (ver README#skills-incluidas-y-skills-externas).",
		"- Diagnóstico post-install: idu-pi status | idu-pi video probe | idu-pi web probe | idu-pi security-scan",
		"",
		"Seguridad:",
		"- No ejecuta bootstrap remoto opaco ni scripts de dependencias.",
		"- Usa pnpm-lock.yaml con --frozen-lockfile --ignore-scripts; pnpm puede descargar paquetes fijados desde el registry/cache configurado.",
		"- No lanza workers ni delega tareas: sólo instala el CLI, shims, perfiles por defecto si faltan, skills y el bloque core (con respaldo) en las instrucciones de los CLIs instalados.",
		"- No enrola proyectos ni crea Project Core.",
		args.addPath
			? "- PATH de usuario: se actualizará sólo porque pasaste --add-path."
			: "- PATH de usuario: sólo se modifica si lo confirmás en modo interactivo.",
		...(detection.node.found
			? []
			: ["", "Instalá Node.js LTS y volvé a ejecutar este instalador."]),
	].join("\n");
}

function plannedCommands(plan) {
	const commands = [];
	const seen = new Set();
	for (const step of plan) {
		if (!step.enabled || step.combinedWithPrevious) continue;
		for (const command of [
			...(step.preCommands ?? []),
			...(step.command ? [step.command] : []),
		]) {
			const rendered = renderCommand(command);
			if (!seen.has(rendered)) {
				seen.add(rendered);
				commands.push(rendered);
			}
		}
	}
	return commands.length ? commands : ["ninguno"];
}

function plannedTouches(plan) {
	const touches = [];
	const seen = new Set();
	for (const step of plan) {
		if (!step.enabled) continue;
		for (const path of step.touches ?? []) {
			if (!seen.has(path)) {
				seen.add(path);
				touches.push(path);
			}
		}
	}
	return touches.length ? touches : ["ninguno"];
}

function formatTool(status) {
	return status.found
		? `found${status.version ? ` (${status.version})` : ""}`
		: "missing";
}

async function askContinue() {
	if (!process.stdin.isTTY) {
		console.log("");
		console.log("stdin no es interactivo; no ejecuto acciones sin --yes.");
		return false;
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (await rl.question("¿Continuar? (s/N) "))
			.trim()
			.toLowerCase();
		return ["s", "si", "sí", "y", "yes"].includes(answer);
	} finally {
		rl.close();
	}
}

async function askAddPath(shimDir) {
	if (args.addPath) return true;
	if (!process.stdin.isTTY) return false;
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (
			await rl.question(
				`La carpeta del shim no está en PATH:\n${shimDir}\n¿Querés agregarla al PATH de usuario? (s/N) `,
			)
		)
			.trim()
			.toLowerCase();
		return ["s", "si", "sí", "y", "yes"].includes(answer);
	} finally {
		rl.close();
	}
}

async function ensureShimPathConfigured(state) {
	if (args.noShim) {
		console.log("PATH no modificado porque --no-shim omite el shim local.");
		return;
	}
	if (state.shimInPath) {
		console.log(`PATH ya contiene: ${state.shimDir}`);
		console.log("PATH no modificado porque ya estaba configurado.");
		return;
	}
	if (await askAddPath(state.shimDir)) {
		if (!addShimToUserPath(state.shimDir)) {
			// POSIX: never edit the user's shell rc automatically.
			console.log("No modifico tu shell rc automáticamente.");
			console.log("Agregá esta línea a tu ~/.profile, ~/.bashrc o config de zsh/fish:");
			console.log(`  export PATH="$PATH:${state.shimDir}"`);
			console.log("Luego abrí una terminal nueva y ejecutá: idu-pi");
			return;
		}
		console.log("PATH de usuario actualizado.");
		console.log("Cerrá y abrí una terminal nueva, luego ejecutá: idu-pi");
		return;
	}
	console.log("No modifiqué PATH automáticamente.");
	console.log(`Agrega esta ruta al PATH: ${state.shimDir}`);
	console.log(
		`Mientras tanto usá: node ${join(packageRoot, "dist", "src", "cli.js")}`,
	);
}

async function runInstaller(plan) {
	for (const step of plan) {
		if (!step.enabled) {
			console.log(step.skipReason);
			continue;
		}
		if (step.name === "Crear shim idu-pi local") {
			installShim();
			continue;
		}
		if (step.combinedWithPrevious) continue;
		for (const command of step.preCommands ?? []) runCommand(command);
		if (!step.command) continue;
		runCommand(step.command);
	}
	const state = detectInstallState();
	await ensureShimPathConfigured(state);
	printPostInstallSummary(state);
}

function printPostInstallSummary(state) {
	const missingOptional = [];
	if (!state.iduframe.found) missingOptional.push("@wladimirfn/iduframe (`npm i -g @wladimirfn/iduframe`)");
	if (!state.ffmpeg.found) missingOptional.push("ffmpeg/ffprobe");
	if (!state.blender.found) missingOptional.push("Blender 5.x + `uvx mcp-for-blender install-addon`");
	if (!state.engram.found) missingOptional.push("Engram (`engram mcp --tools=agent`)");
	if (missingOptional.length > 0) {
		console.log("");
		console.log("Dependencias opcionales no detectadas ahora (solo necesarias si usás esas capacidades; detalle en README.md):");
		for (const item of missingOptional) console.log(`- ${item}`);
	}
	console.log("Para comprobar herramientas multimedia/web después de instalar: idu-pi video probe | idu-pi web probe");
	reportCompatibility();
}

/**
 * Read-only video/music/voice readiness after the install (#733). It never
 * starts or installs anything; `idu-pi setup compatibility --full` does.
 */
function reportCompatibility() {
	const cli = join(packageRoot, "dist", "src", "cli.js");
	if (process.env.IDU_PI_INSTALL_SKIP_COMPAT === "1" || !existsSync(cli)) return;
	try {
		const out = execFileSync(process.execPath, [cli, "setup", "compatibility", "--check"], {
			encoding: "utf8",
			timeout: 60_000,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		console.log("");
		console.log("Compatibilidad video/música/voz (idu-pi setup compatibility --check; --full arranca los motores locales):");
		console.log(out.trimEnd());
	} catch (error) {
		console.log(`No pude comprobar la compatibilidad: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function addShimToUserPath(shimDir) {
	const markerFile = process.env.IDU_PI_INSTALL_TEST_USER_PATH_FILE;
	if (markerFile) {
		const current = process.env.IDU_PI_INSTALL_TEST_USER_PATH ?? "";
		const next = appendPathEntry(current, shimDir);
		writeFileSync(markerFile, next, "utf8");
		return true;
	}
	if (process.platform !== "win32") {
		// Editing a shell rc file is not reversible from here: the installer does
		// not know whether the user runs bash, zsh or fish, and cannot undo the
		// line on uninstall. Report the unsupported case instead of throwing, so a
		// Linux install with --add-path finishes with instructions rather than a
		// stack trace.
		return false;
	}
	const current = execFileSync(
		"powershell",
		[
			"-NoProfile",
			"-Command",
			"[Environment]::GetEnvironmentVariable('Path', 'User')",
		],
		{ encoding: "utf8" },
	).trim();
	const next = appendPathEntry(current, shimDir);
	if (next === current) return true;
	execFileSync(
		"powershell",
		[
			"-NoProfile",
			"-Command",
			"[Environment]::SetEnvironmentVariable('Path', $env:IDU_PI_INSTALL_NEXT_USER_PATH, 'User')",
		],
		{
			env: { ...process.env, IDU_PI_INSTALL_NEXT_USER_PATH: next },
			stdio: ["ignore", "ignore", "pipe"],
		},
	);
	return true;
}

function appendPathEntry(current, entry) {
	const entries = current
		.split(delimiter)
		.map((value) => value.trim())
		.filter(Boolean);
	const normalizedEntry = normalizePath(entry);
	if (entries.some((value) => normalizePath(value) === normalizedEntry)) {
		return current;
	}
	return [...entries, entry].join(delimiter);
}

function runCommand(commandTuple) {
	const [command, commandArgs, commandEnv] = commandTuple;
	const env = commandEnv ? { ...process.env, ...commandEnv } : process.env;
	console.log(`> ${renderCommand(commandTuple)}`);
	if (process.env.IDU_PI_INSTALL_TEST_SKIP_COMMANDS === "1") return;
	try {
		if (process.platform === "win32") {
			execSync(renderShellCommand(commandTuple), {
				cwd: packageRoot,
				env,
				stdio: "inherit",
			});
			return;
		}
		execFileSync(command, commandArgs, {
			cwd: packageRoot,
			env,
			stdio: "inherit",
		});
	} catch {
		throw new Error(`Falló comando: ${renderCommand(commandTuple)}`);
	}
}

function writeLauncherShim(shimDir, shimName, targetScriptPath) {
	if (process.platform !== "win32") {
		// POSIX has no .cmd/.ps1 equivalent: without this branch the installer wrote
		// two files the shell cannot execute, so `idu-pi`/`idupi` never resolved on Linux
		// even though the CLI itself already ran there.
		const shimPath = join(shimDir, shimName);
		const content = `#!/bin/sh\nexec node ${shQuote(targetScriptPath)} "$@"\n`;
		writeIfChangedWithBackup(shimPath, content, shimName, "");
		// writeFileSync does not carry the exec bit; 0o755 is what makes the shim
		// runnable without an explicit `sh` prefix.
		chmodSync(shimPath, 0o755);
		return;
	}

	const cmdPath = join(shimDir, `${shimName}.cmd`);
	const ps1Path = join(shimDir, `${shimName}.ps1`);
	const cmdContent = `@echo off\r\nnode "${targetScriptPath}" %*\r\n`;
	const ps1Content = `& node "${targetScriptPath}" @args\n`;
	writeIfChangedWithBackup(cmdPath, cmdContent, shimName, ".cmd");
	writeIfChangedWithBackup(ps1Path, ps1Content, shimName, ".ps1");
}

function installShim() {
	const state = detectInstallState();
	mkdirSync(state.shimDir, { recursive: true });
	writeLauncherShim(state.shimDir, "idu-pi", join(packageRoot, "dist", "src", "cli.js"));
	writeLauncherShim(state.shimDir, "idupi", join(packageRoot, "dist", "src", "idupi-bin.js"));
	// PODA's own terminal: `poda` opens it straight away.
	writeLauncherShim(state.shimDir, "poda", join(packageRoot, "dist", "src", "poda-bin.js"));
	console.log(`Shims idu-pi, idupi y poda instalados/verificados en: ${state.shimDir}`);
}

function writeIfChangedWithBackup(path, content, prefix, extension) {
	if (existsSync(path)) {
		const current = readFileSync(path, "utf8");
		if (current === content) return;
		const backupPath = join(
			dirname(path),
			`${prefix}.backup-${timestamp(new Date())}${extension}`,
		);
		writeFileSync(backupPath, current, "utf8");
	}
	writeFileSync(path, content, "utf8");
}

function runCapture(command, commandArgs, extraEnv = undefined) {
	const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
	if (process.platform === "win32") {
		return execSync(renderShellCommand([command, commandArgs]), {
			cwd: packageRoot,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
	}
	return execFileSync(command, commandArgs, {
		cwd: packageRoot,
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
}

function renderCommand(commandTuple) {
	const [command, commandArgs, commandEnv] = commandTuple;
	const env = Object.entries(commandEnv ?? {}).map(([key, value]) => `${key}=${value}`);
	return [...env, command, ...commandArgs].join(" ");
}

function renderShellCommand(commandTuple) {
	const [command, commandArgs] = commandTuple;
	return [command, ...commandArgs].map(shellQuote).join(" ");
}

function shellQuote(value) {
	return /^[A-Za-z0-9_./:-]+$/u.test(value)
		? value
		: `"${value.replace(/"/gu, '\\"')}"`;
}

function timestamp(date) {
	const pad = (value) => String(value).padStart(2, "0");
	return [
		date.getFullYear(),
		pad(date.getMonth() + 1),
		pad(date.getDate()),
		"-",
		pad(date.getHours()),
		pad(date.getMinutes()),
		pad(date.getSeconds()),
	].join("");
}

function normalizePath(path) {
	const normalized = resolve(path.trim());
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
