// prepare: a neutral workspace copied from the task base, its git base commit and its setup commands.
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { commandWithNode, fail, git, parseArgs, readTask, runCapture, runDirOf } from "./common.mjs";

export async function prepare(argv) {
	const args = parseArgs(argv, { values: ["task", "arm", "rep", "series", "runs"] });
	if (!args.task) fail("prepare necesita --task <dir>");
	if (args.arm !== "A" && args.arm !== "B") fail("prepare necesita --arm A|B");
	if (!args.series || !/^[A-Za-z0-9._-]+$/.test(args.series)) fail("prepare necesita --series <name>");
	if (!args.rep || !/^\d+$/.test(args.rep)) fail("prepare necesita --rep N");
	const { dir, task } = readTask(args.task);
	const runDir = runDirOf({ taskId: task.id, arm: args.arm, rep: args.rep, series: args.series, runs: args.runs });
	const workspace = join(runDir, "proyecto");
	if (existsSync(workspace) || existsSync(runDir)) fail(`Ya existe ${runDir}: no lo toco.`);
	await makeWorkspace({ dir, task, workspace });
	process.stdout.write(`workspace: ${workspace}\n`);
}

/** The project of a task as an assistant finds it: base files, setup and one base commit. */
export async function makeWorkspace({ dir, task, workspace }) {
	mkdirSync(workspace, { recursive: true });
	const base = join(dir, "base");
	if (existsSync(base)) cpSync(base, workspace, { recursive: true });

	git(["init", "-q"], workspace);
	git(["config", "user.name", "lab"], workspace);
	git(["config", "user.email", "lab@local"], workspace);
	for (const raw of task.setup) {
		if (!Array.isArray(raw) || raw.length === 0) fail("setup contiene una orden vacía");
		const [cmd, cmdArgs] = commandWithNode(raw);
		const result = await runCapture(cmd, cmdArgs, { cwd: workspace, timeoutMs: 10 * 60_000 });
		if (result.code !== 0) {
			fail(`Falló la orden de setup ${raw.join(" ")} (código ${result.code}): ${(result.err || result.out).trim().slice(0, 600)}`);
		}
	}
	// After the setup, so that what it writes (a lock file) is not counted as a change of the assistant.
	git(["add", "-A"], workspace);
	git(["commit", "-q", "--allow-empty", "-m", "base"], workspace);
}
