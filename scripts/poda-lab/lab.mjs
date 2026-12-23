#!/usr/bin/env node
// Measuring lab: ARM A (plain clean Claude Code) against ARM B (PODA).
import { contextCommand, runCommand } from "./run.mjs";
import { fail } from "./common.mjs";
import { freezeCommand } from "./freeze.mjs";
import { judgeCommand } from "./judge.mjs";
import { planCommand } from "./plan.mjs";
import { prepare } from "./prepare.mjs";
import { forensicsCommand } from "./forensics.mjs";
import { rejudgeCommand, validateCommand } from "./rejudge.mjs";
import { reportCommand } from "./report.mjs";

const [, , command, ...rest] = process.argv;
const commands = {
	prepare,
	freeze: freezeCommand,
	run: runCommand,
	context: contextCommand,
	judge: judgeCommand,
	validate: validateCommand,
	rejudge: rejudgeCommand,
	forensics: forensicsCommand,
	report: reportCommand,
	plan: planCommand,
};

if (!command || !Object.hasOwn(commands, command)) {
	fail("Uso: node scripts/poda-lab/lab.mjs prepare|freeze|run|context|judge|validate|rejudge|forensics|report|plan ...");
}

try {
	await commands[command](rest);
} catch (err) {
	if (!process.exitCode) process.exitCode = 1;
	process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
}
