#!/usr/bin/env node
/**
 * Runs the 28 offline survival scenarios with one provider and with the survival
 * modules, and prints the comparison. Providers are simulated: no figure here is
 * evidence about a real one. Build first: the scenarios run from dist/.
 *
 *   node scripts/poda-p07-5/run-survival-scenarios.mjs [--json <file>]
 */
import { writeFileSync } from "node:fs";

const load = (name) => import(new URL(`../../dist/test/fixtures/${name}.js`, import.meta.url).href);
const { SURVIVAL_SCENARIOS } = await load("poda-survival-scenarios");
const { simulatePodaMission } = await load("poda-survival-simulator");

const results = [];
for (const { id, title, scenario, expect } of SURVIVAL_SCENARIOS) {
	const survival = await simulatePodaMission(scenario, "survival");
	const single = await simulatePodaMission(scenario, "single_provider");
	const failed = expect(survival, single).filter(([, holds]) => !holds).map(([fact]) => fact);
	results.push({ id, title, units: scenario.units ?? 3, passed: failed.length === 0, failed, single, survival });
}

const cell = (result, units) =>
	`${result.verifiedUnits}/${units} | ${result.newTokens} | ${result.grossTokens} | ${result.totalSeconds}`;
console.log("Simulated providers. One provider (today) against the survival modules.\n");
console.log("| # | Scenario | Verified | New | Gross | Seconds | Verified | New | Gross | Seconds | Migrations | Stops | Writes not repeated |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const { id, title, units, single, survival, passed } of results) {
	console.log(
		`| ${id} | ${title}${passed ? "" : " (FAILED)"} | ${cell(single, units)} | ${cell(survival, units)} | ${survival.migrations.length} | ${single.interventions} -> ${survival.interventions} | ${survival.duplicatesAvoided} |`,
	);
}
const total = (strategy, key) => results.reduce((sum, result) => sum + result[strategy][key], 0);
const summary = Object.fromEntries(
	["single", "survival"].map((strategy) => [
		strategy,
		{
			missionsFinished: results.filter((result) => result[strategy].ended === "completed").length,
			verifiedUnits: total(strategy, "verifiedUnits"),
			newTokens: total(strategy, "newTokens"),
			grossTokens: total(strategy, "grossTokens"),
			interventions: total(strategy, "interventions"),
			rebuildNewTokens: total(strategy, "rebuildNewTokens"),
			corrections: total(strategy, "corrections"),
			violations: results.flatMap((result) => result[strategy].violations).length,
		},
	]),
);
console.log(`\n${JSON.stringify(summary, null, 2)}`);
const output = process.argv.indexOf("--json");
if (output >= 0) writeFileSync(process.argv[output + 1], `${JSON.stringify({ evidence: "simulated", summary, results }, null, 2)}\n`);
process.exit(results.every((result) => result.passed) ? 0 : 1);
