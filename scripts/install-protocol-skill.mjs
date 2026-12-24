#!/usr/bin/env node
/**
 * Installs idu-pi's bundled skills into every orchestrator harness on this
 * machine, and keeps the in-repo copies byte-identical.
 *
 * Why this exists: the protocol used to live only in the repo. Pi had it
 * installed; OpenCode, Claude, Gemini and Codex did not. So a rule that said
 * "call idu_capabilities with include_quota before delegating" was documented,
 * tested, and never executed by the harnesses the user actually runs. A
 * protocol nobody loads is a comment. Nothing in the code can detect that, so
 * it has to be a step that runs.
 *
 * The same failure mode applies to any bundled skill, so this walks a list of
 * skills rather than one hardcoded name. A skill's file list must cover every
 * file a harness needs to load it; a file missing from that list is a file that
 * silently stays behind on each machine.
 *
 * Run it with:  node scripts/install-protocol-skill.mjs [--check] [--only <skill>]
 *
 * --check verifies without writing, for CI and preflight.
 * --only restricts check and copy to one bundled skill (for example
 * --only idu-pi-parent-protocol), leaving every other skill untouched.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Each bundled skill and every file a harness needs in order to load it.
 * Paths are relative to `skills-bundle/<name>/`.
 */
const skills = [
	{
		name: "idu-pi-parent-protocol",
		// SKILL.md last: if an upgrade is interrupted, the previous SKILL.md is
		// left with extra reference files instead of a new SKILL.md whose
		// references were not copied yet.
		files: [
			"compatibility.md",
			"references/delegation.md",
			"references/recovery.md",
			"references/providers.md",
			"references/memory.md",
			"references/diagnostics.md",
			"SKILL.md",
		],
	},
	{
		name: "ecosystem-citizen",
		files: ["SKILL.md"],
	},
	{
		name: "security-audit-practice",
		files: ["SKILL.md", "fragments/hunter.md", "fragments/verifier.md"],
	},
	{
		name: "video-production",
		files: [
			"SKILL.md",
			"validar_motion.py",
			"render_frames.mjs",
			"references/video-lanes.json",
			"references/style-brief.md",
			"references/art-direction.md",
			"references/visual-qa.md",
		],
	},
	{
		name: "story-continuity",
		files: [
			"SKILL.md",
			"references/artifact-chain.md",
			"references/continuity-locks.md",
			"references/character-continuity.md",
			"references/review-checklist.md",
			"references/attribution.md",
		],
	},
	{
		name: "shader-fx",
		files: [
			"SKILL.md",
			"references/glsl-patterns.md",
			"references/hyperframes-integration.md",
			"references/attribution.md",
		],
	},
	{
		name: "voice-narration",
		files: [
			"SKILL.md",
			"validar_video_audio.py",
			"voz_validator.py",
			"tts_es.py",
			"tts_cleanup.py",
			"test_validar_video_audio.py",
			"test_tts_cleanup.py",
		],
	},
	{
		name: "blender-cinematic",
		files: ["SKILL.md"],
	},
	{
		name: "remotion-engine",
		files: ["SKILL.md"],
	},
	{
		name: "conversational-explainer",
		files: ["SKILL.md", "references/architecture-patterns.md"],
	},
	{
		name: "youtube-thumbnail",
		files: ["SKILL.md", "references/ctr-formulas-and-craft.md"],
	},
	{
		name: "python-manim",
		files: ["SKILL.md"],
	},
	{
		name: "web-craft",
		files: [
			"SKILL.md",
			"capture_web.mjs",
			"references/app-stack.md",
			"references/web-visual-qa.md",
		],
	},
	{
		name: "kanagawa-html",
		files: ["SKILL.md", "validate_palette.js"],
	},
	{
		name: "bug-hunter",
		files: ["SKILL.md", "README.md"],
	},
	{
		name: "codebase-audit-pre-push",
		files: ["SKILL.md"],
	},
	{
		name: "higgsfield-scene",
		files: ["SKILL.md"],
	},
	{
		name: "jq",
		files: ["SKILL.md"],
	},
	{
		name: "mcp-work-discipline",
		files: ["SKILL.md"],
	},
	{
		name: "music-composition",
		files: ["SKILL.md"],
	},
	{
		name: "performance-optimizer",
		files: ["SKILL.md", "README.md"],
	},
	{
		name: "project-understanding",
		files: ["SKILL.md"],
	},
	{
		name: "skill-check",
		files: ["SKILL.md"],
	},
	{
		name: "soul-icons",
		files: ["SKILL.md"],
	},
	{
		name: "technical-change-tracker",
		files: ["SKILL.md"],
	},
];

/** In-repo mirrors that must stay byte-identical to the bundle. */
const inRepoMirrors = [join(".agents", "skills"), join(".pi", "skills")];

/**
 * Where each harness loads skills from.
 *
 * A harness missing from this list is a harness that silently does not get the
 * skill. Adding one is the whole point of this file existing.
 */
const targets = [
	{ harness: "opencode", dir: join(homedir(), ".config", "opencode", "skills") },
	{ harness: "claude", dir: join(homedir(), ".claude", "skills") },
	{ harness: "pi", dir: join(homedir(), ".pi", "agent", "skills") },
	{ harness: "gemini", dir: join(homedir(), ".gemini", "skills") },
	{ harness: "antigravity-cli", dir: join(homedir(), ".gemini", "antigravity-cli", "skills") },
	{ harness: "antigravity", dir: join(homedir(), ".gemini", "antigravity", "skills") },
	{ harness: "codex", dir: join(homedir(), ".codex", "skills") },
	{ harness: "qwen", dir: join(homedir(), ".qwen", "skills") },
	{ harness: "agents", dir: join(homedir(), ".agents", "skills") },
];

const argv = process.argv.slice(2);
const check = argv.includes("--check");
let only = null;
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "--only") {
		only = argv[i + 1] ?? null;
		if (!only || only.startsWith("--")) {
			console.error("Falta el nombre de la skill después de --only");
			process.exit(1);
		}
		i++;
	} else if (arg.startsWith("--only=")) {
		only = arg.slice("--only=".length);
		if (!only) {
			console.error("Falta el nombre de la skill después de --only=");
			process.exit(1);
		}
	} else if (arg !== "--check") {
		console.error(`Opción desconocida: ${arg}`);
		process.exit(1);
	}
}
if (only !== null && !skills.some((skill) => skill.name === only)) {
	console.error(`No existe la skill en el bundle: ${only}`);
	process.exit(1);
}
const selectedSkills = only === null ? skills : skills.filter((skill) => skill.name === only);

let drift = 0;
let installed = 0;
let alreadyCurrent = 0;
let skipped = 0;
let backedUp = 0;
/** Out of every skills folder, so that no harness loads the old copy. */
const backupDir = join(process.env.IDU_HOME || join(homedir(), ".idu"), "backups", `skills-${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${process.pid}`);

function sameBytes(path, canonical) {
	if (!existsSync(path)) return false;
	try {
		return readFileSync(path).equals(canonical);
	} catch {
		return false;
	}
}

function write(path, canonical) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, canonical);
}

for (const skill of selectedSkills) {
	const sourceDir = join(repoRoot, "skills-bundle", skill.name);
	const missing = skill.files.filter((file) => !existsSync(join(sourceDir, file)));
	if (missing.length > 0) {
		console.error(`No existe ${join(sourceDir, missing[0])}`);
		process.exit(1);
	}

	const skillHash = createHash("sha256")
		.update(readFileSync(join(sourceDir, "SKILL.md")))
		.digest("hex")
		.slice(0, 16);

	for (const file of skill.files) {
		const canonical = readFileSync(join(sourceDir, file));

		for (const mirrorBase of inRepoMirrors) {
			const copy = join(repoRoot, mirrorBase, skill.name, file);
			if (sameBytes(copy, canonical)) continue;
			drift++;
			if (!check) write(copy, canonical);
			console.log(`${check ? "DRIFT" : "synced"}  ${copy.slice(repoRoot.length + 1)}`);
		}

		for (const { harness, dir } of targets) {
			const canCreateOnInstall = !check && existsSync(dirname(dir));
			if (!existsSync(dir) && !canCreateOnInstall) {
				skipped++;
				console.log(`skip      ${harness}: ${dir} no existe en esta maquina`);
				continue;
			}
			const dest = join(dir, skill.name, file);
			if (sameBytes(dest, canonical)) {
				alreadyCurrent++;
				continue;
			}
			installed++;
			if (!check) {
				// It may be an older version of ours or the user's own changes: nothing here can tell, so what was there is kept.
				if (existsSync(dest)) {
					write(join(backupDir, harness, skill.name, file), readFileSync(dest));
					backedUp++;
				}
				write(dest, canonical);
			}
			console.log(`${check ? (existsSync(dest) ? "STALE" : "MISSING") : "installed"}  ${harness} -> ${dest}`);
		}
	}

	console.log("");
	console.log(`fuente: skills-bundle/${skill.name}  sha256:${skillHash}`);
}

console.log("");
console.log(`skills declarados: ${selectedSkills.length}${only === null ? "" : ` (--only ${only})`}`);
console.log(`copias en el repo desalineadas: ${drift}`);
console.log(`${check ? "archivos viejos o que faltan" : "archivos instalados o actualizados"}: ${installed} | ya al dia: ${alreadyCurrent} | omitidos: ${skipped}`);
if (backedUp > 0) console.log(`lo que se reemplazó (${backedUp} archivos) está en ${backupDir}`);

if (check && (drift > 0 || installed > 0)) {
	console.log("");
	console.log("Para alinear: node scripts/install-protocol-skill.mjs");
	process.exit(1);
}
