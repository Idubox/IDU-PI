#!/usr/bin/env node
/**
 * Compares the survival strategies mission by mission: the 28 scenarios and other
 * missions drawn from a seed. Providers are simulated. Build first.
 *
 *   node scripts/poda-p07-5/compare-survival-strategies.mjs [--drawn <n>] [--seed <first>] [--json <file>]
 */
import { writeFileSync } from "node:fs";

const load = (name) => import(new URL(`../../dist/test/fixtures/${name}.js`, import.meta.url).href);
const { SURVIVAL_SCENARIOS } = await load("poda-survival-scenarios");
const { ARMS, COMPARISON_GROUPS, drawScenario, groupsOf, profilesOf, runArms } = await load("poda-survival-comparison");
const option = (name, fallback) => {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : fallback;
};

const study = async (id, title, scenario) => {
	const units = scenario.units ?? 3;
	const arms = await runArms(scenario);
	return { id, title, units, arms, groups: groupsOf(arms), profiles: profilesOf(arms, units) };
};
const summarize = (results) => ({
	missions: results.length,
	arms: Object.fromEntries(
		ARMS.map((arm) => {
			const own = results.map((result) => result.arms[arm]);
			const total = (key) => own.reduce((sum, result) => sum + result[key], 0);
			const [verifiedUnits, newTokens, seconds] = [total("verifiedUnits"), total("newTokens"), total("totalSeconds")];
			return [
				arm,
				{
					finished: own.filter((result) => result.ended === "completed").length,
					verifiedUnits,
					newTokens,
					newTokensPerUnit: verifiedUnits ? Math.round(newTokens / verifiedUnits) : null,
					seconds,
					waitSeconds: total("waitSeconds"),
					interventions: total("interventions"),
					missionsThatUsedAReserve: own.filter((result) => result.violations.some((entry) => /was used/.test(entry))).length,
					missionsWithUnknownQuota: own.filter((result) => result.violations.some((entry) => /not known/.test(entry))).length,
				},
			];
		}),
	),
	groups: Object.fromEntries(COMPARISON_GROUPS.map((group) => [group, results.filter((result) => result.groups.includes(group)).map((result) => result.id)])),
	profiles: Object.fromEntries(
		results[0].profiles.map(({ profile }, index) => {
			const own = results.map((result) => result.profiles[index]);
			const count = (test) => own.filter(test).length;
			return [
				profile,
				{
					survivalChosenAlone: count((entry) => entry.arm === "survival" && entry.sameResult.length === 0),
					sameResultAsAnother: count((entry) => entry.arm !== null && entry.sameResult.length > 0),
					oneProviderChosenAlone: count((entry) => entry.arm !== null && entry.arm !== "survival" && entry.sameResult.length === 0),
					asksTheOperator: count((entry) => entry.arm === null),
					stable: count((entry) => entry.stable),
				},
			];
		}),
	),
});

const known = [];
for (const { id, title, scenario } of SURVIVAL_SCENARIOS) known.push(await study(id, title, scenario));
const first = Number(option("--seed", "1"));
const drawn = [];
for (let seed = first; seed < first + Number(option("--drawn", "200")); seed += 1) drawn.push(await study(seed, `seed ${seed}`, drawScenario(seed).scenario));

const cell = (result, units) => `${result.verifiedUnits}/${units} ${result.newTokens} ${result.totalSeconds}s`;
console.log("Simulated providers. Each cell: verified units, new tokens, seconds.\n");
console.log(`| # | Scenario | ${ARMS.join(" | ")} | Groups |\n|---|---|---|---|---|---|---|`);
for (const { id, title, units, arms, groups } of known) {
	console.log(`| ${id} | ${title} | ${ARMS.map((arm) => cell(arms[arm], units)).join(" | ")} | ${groups.join(", ")} |`);
}
const summary = { scenarios: summarize(known), ...(drawn.length > 0 ? { drawn: summarize(drawn) } : {}) };
console.log(`\n${JSON.stringify(summary, null, 1)}`);
const output = option("--json");
if (output) writeFileSync(output, `${JSON.stringify({ evidence: "simulated", summary, known, drawn }, null, 1)}\n`, { flag: "wx" });
