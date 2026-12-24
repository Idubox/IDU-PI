// plan: alternated order of arms. A first in one task, B first in the next; reversed in the next repetition.
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, parseArgs, readJson } from "./common.mjs";

export async function planCommand(argv) {
	const args = parseArgs(argv, { values: ["tasks", "reps", "series"] });
	if (!args.tasks) fail("plan necesita --tasks <dir>");
	if (!args.series || !/^[A-Za-z0-9._-]+$/.test(args.series)) fail("plan necesita --series <name>");
	const reps = args.reps !== undefined ? Number(args.reps) : 1;
	if (!Number.isInteger(reps) || reps <= 0) fail("plan necesita --reps N (entero mayor que 0)");
	const root = resolve(args.tasks);
	if (!existsSync(root)) fail(`No existe ${root}`);
	const tasks = [];
	for (const name of readdirSync(root).sort()) {
		const file = join(root, name, "task.json");
		if (!existsSync(file)) continue;
		const task = readJson(file);
		if (task?.id) tasks.push({ id: String(task.id), dir: name });
	}
	tasks.sort((a, b) => a.id.localeCompare(b.id));
	if (tasks.length === 0) fail(`No encontré tareas en ${root}`);
	const lines = [`Serie: ${args.series} · repeticiones: ${reps} · tareas: ${tasks.map((task) => task.id).join(", ")}`];
	let step = 0;
	for (let rep = 1; rep <= reps; rep++) {
		tasks.forEach((task, index) => {
			step += 1;
			const aFirst = (index + rep) % 2 === 1;
			const order = aFirst ? "A B" : "B A";
			lines.push(`${step}. rep ${rep} · ${task.id} · ${order}`);
		});
	}
	process.stdout.write(`${lines.join("\n")}\n`);
}
