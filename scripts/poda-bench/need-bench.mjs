// PODA file prediction benchmark: how long `predictFiles` takes, how many git it starts and what it answers.
// Usage (after building the repository): node scripts/poda-bench/need-bench.mjs [answers.json] [dist-folder]
//
// With a file name it writes the answers there: comparing the files of two versions (another dist folder, over the same
// tree) says whether a change kept them.
// No model is called; it only runs git in the current folder.
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const dist = (path) => import(pathToFileURL(join(resolve(process.argv[3] ?? "dist"), "src", path)).href);
const { predictFiles } = await dist("poda/terminal/need-prediction.js");
const { safeGitEnv } = await dist("git-safe.js");

const NEEDS = [
	"arregla la cuota",
	"fix quota",
	"revisa por qué killChildTreeAsync no cierra los procesos de una delegación al cancelar",
	"the runner does not write runnerPidStartedAt before the stop arrives",
	"cambia el corte de palabras de la pantalla en render.ts cuando la ventana es estrecha",
	"añade una prueba para PodaUpdater cuando npm falla",
	"document how the armario broker chooses servers and skills for a clean agent",
	"src/poda/terminal/costs.ts workCost estimated price of cache reads",
	"el archivo de sesiones del usuario se daña al guardar dos veces a la vez",
	"test file user server window row column word",
	"const function type",
	"zzzunknownword",
];
const ROUNDS = 5;

function counted() {
	let env = null;
	const seen = { git: 0, bytes: 0 };
	const run = (dir, args, timeout, maxBuffer) => {
		if (env === null) {
			env = { ...safeGitEnv(dir), GIT_TERMINAL_PROMPT: "0" };
			seen.git++;
		}
		seen.git++;
		return new Promise((done) =>
			execFile("git", ["-C", dir, ...args], { env, encoding: "utf8", timeout, maxBuffer, windowsHide: true }, (err, stdout) => {
				seen.bytes += stdout?.length ?? 0;
				done({ ok: !err, stdout: stdout ?? "" });
			}),
		);
	};
	return { seen, run };
}

const at = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
const answers = {};
const all = [];
for (const need of NEEDS) {
	const times = [];
	let seen;
	for (let round = 0; round <= ROUNDS; round++) {
		const git = counted();
		const from = performance.now();
		const found = await predictFiles({ workingDir: process.cwd(), need, runGit: git.run });
		// The first one warms the disk cache and is not counted.
		if (round > 0) times.push(performance.now() - from);
		seen = git.seen;
		answers[need] = found.map((file) => ({ ...file, score: Math.round(file.score * 1e6) / 1e6 }));
	}
	times.sort((a, b) => a - b);
	all.push(...times);
	console.log(`${at(times, 0.5).toFixed(0).padStart(5)} ms (max ${times.at(-1).toFixed(0)}) · ${String(seen.git).padStart(2)} git · ${(seen.bytes / 1024).toFixed(0)} KB read · ${answers[need].length} files · ${need}`);
}
all.sort((a, b) => a - b);
console.log(`all: median ${at(all, 0.5).toFixed(0)} ms, p95 ${at(all, 0.95).toFixed(0)} ms`);
if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(answers, null, "\t")}\n`);
