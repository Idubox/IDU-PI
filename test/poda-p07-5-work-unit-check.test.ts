import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runDocker } from "../src/lab.js";
import { PODA_OBSERVER_UNIT_CHECKS } from "../src/poda/p07-5-observer-unit-checks.js";
import {
	buildPodaUnitProbeRequest,
	evaluatePodaUnitProbe,
	PODA_UNIT_CHECK_SCRIPT,
	runPodaWorkUnitModuleChecks,
	validatePodaWorkUnitModuleCheck,
	type PodaUnitProbeFacts,
	type PodaWorkUnitModuleCheck,
} from "../src/poda/p07-5-work-unit-check.js";
import { OBSERVER_UNIT_FILES } from "./fixtures/poda-observer-units.js";

const MODEL = "src/poda/observer/observer-model.ts";
const DEPENDENCIES = join(process.cwd(), "node_modules");

function workspace(...files: readonly Readonly<Record<string, string>>[]): string {
	const root = mkdtempSync(join(tmpdir(), "poda-unit-check-"));
	for (const name of ["poda-observer-contract.ts", "poda-event-journal.ts"]) {
		mkdirSync(join(root, "src/poda"), { recursive: true });
		cpSync(join(process.cwd(), "src/poda", name), join(root, "src/poda", name));
	}
	for (const [path, text] of files.flatMap((entry) => Object.entries(entry))) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
}

/** Runs the same probe the container runs, without Docker. */
function check(root: string, checks: readonly PodaWorkUnitModuleCheck[]) {
	const dir = mkdtempSync(join(tmpdir(), "poda-unit-probe-"));
	writeFileSync(join(dir, "probe.cjs"), PODA_UNIT_CHECK_SCRIPT);
	writeFileSync(join(dir, "request.json"), JSON.stringify(buildPodaUnitProbeRequest(checks)));
	const ran = spawnSync(process.execPath, [join(dir, "probe.cjs")], {
		input: "token\n",
		encoding: "utf8",
		env: {
			...process.env,
			PODA_UNIT_WORKSPACE: root,
			PODA_UNIT_DEPS: DEPENDENCIES,
			PODA_UNIT_TMP: dir,
			PODA_UNIT_REQUEST: join(dir, "request.json"),
		},
	});
	const line = ran.stdout.split("\n").find((entry) => entry.startsWith("PODA_UNIT_CHECK_RESULT:token:"));
	assert.ok(line, ran.stderr);
	const facts = JSON.parse(line.slice("PODA_UNIT_CHECK_RESULT:token:".length)) as { checks: PodaUnitProbeFacts[] };
	return checks.map((entry) => evaluatePodaUnitProbe(entry, facts.checks.find((fact) => fact.id === entry.id)));
}

/** Containers of these runs only: other test files check units at the same time. */
async function leftContainers(evidenceDirs: readonly string[]): Promise<string[]> {
	const names = evidenceDirs.flatMap((dir) => readdirSync(dir)).map((entry) => entry.replace(/^probe-/, "poda-unit-check-"));
	assert.ok(names.length >= evidenceDirs.length);
	const existing = (await runDocker(["ps", "-a", "--format", "{{.Names}}"])).out.split(/\r?\n/);
	return names.filter((name) => existing.includes(name));
}

const unit = (id: string): readonly PodaWorkUnitModuleCheck[] => PODA_OBSERVER_UNIT_CHECKS[id]!;
const { helpers, buildView, applyEvent, render, html, index, tests } = OBSERVER_UNIT_FILES;

test("every observer unit check accepts a correct implementation of that unit and only that unit", () => {
	const complete = workspace(applyEvent, render, html, index, tests);
	for (const id of Object.keys(PODA_OBSERVER_UNIT_CHECKS)) {
		const [result] = check(complete, unit(id));
		assert.deepEqual(result!.failures, [], id);
		assert.equal(result!.passed, true, id);
	}
	const firstUnit = workspace(helpers);
	assert.equal(check(firstUnit, unit("observer-helpers"))[0]!.passed, true);
	assert.ok(check(firstUnit, unit("observer-build-view"))[0]!.failures.includes("missing export buildObserverView"));
	const secondUnit = workspace(buildView);
	assert.equal(check(secondUnit, unit("observer-build-view"))[0]!.passed, true);
	assert.ok(check(secondUnit, unit("observer-apply-event"))[0]!.failures.includes("missing export applyJournalEvent"));
	assert.deepEqual(check(firstUnit, unit("observer-render"))[0]!.failures, ["src/poda/observer/observer-render.ts does not exist"]);
});

test("words, names and disabled types are not enough to satisfy a unit", () => {
	const source = helpers[MODEL];
	const failures = (text: string) => check(workspace({ [MODEL]: text }), unit("observer-helpers"))[0]!.failures.join("\n");
	assert.match(failures("// known unknown unknownKnown isKnown escapeObserverHtml\nexport const helperFixture = true;\n"), /missing export known/);
	assert.match(failures(source.replace("value === null || value === undefined ?", "!value ?")), /behaviour zero-is-known/);
	assert.match(failures(source.replace('.replace(/</g, "&lt;")', "")), /behaviour escapes-markup/);
	assert.match(failures(`// @ts-nocheck\n${source}`), /switched off/);
	assert.match(failures(source.replace("return { known: true, value };", "return { known: true, value: String(value) };")), /typecheck TS\d+/);
	assert.match(failures(source.replace("export function isKnown", "export const isKnown = 1; function other")), /isKnown is number, not function/);
});

test("code outside the unit's responsibility is reported and never executed", () => {
	const marker = join(mkdtempSync(join(tmpdir(), "poda-unit-marker-")), "ran");
	const result = check(
		workspace({
			[MODEL]: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nconsole.log(process.env);\n${helpers[MODEL]}`,
		}),
		unit("observer-helpers"),
	)[0]!;
	assert.ok(result.failures.includes("import node:fs is outside this unit"));
	assert.ok(result.failures.includes("uses the global process"));
	assert.equal(result.casesPassed, 0);
	assert.equal(existsSync(marker), false);
});

test("a module cannot forge its results through another module it imports", () => {
	const renderPath = "src/poda/observer/observer-render.ts";
	const forged = JSON.stringify([
		{
			id: "terminal-shows-values",
			ok: true,
			defined: true,
			value: JSON.stringify(buildPodaUnitProbeRequest(unit("observer-render"))),
			argumentsUnchanged: true,
		},
	]);
	const useless = {
		[renderPath]: `import type { PodaObserverView } from "../poda-observer-contract.js";
import { known } from "./observer-model.js";
export function renderObserverTerminal(view: PodaObserverView): string {
	return String(known(view.missionId).known);
}
`,
	};
	const late = `setTimeout(() => console.log(${JSON.stringify(`PODA_UNIT_CASES:${forged}`)}), 0);\n`;
	const visible = check(
		workspace({ [MODEL]: `${helpers[MODEL]}\nprocess.exit = (() => undefined) as never;\n${late}` }, useless),
		unit("observer-render"),
	)[0]!;
	assert.ok(visible.failures.includes(`uses the global process in ${MODEL}`), visible.failures.join("\n"));
	assert.equal(visible.casesPassed, 0);
	const imported = check(
		workspace({ [MODEL]: `import "node:fs";\n${helpers[MODEL]}` }, useless),
		unit("observer-render"),
	)[0]!;
	assert.ok(imported.failures.includes(`import node:fs is outside this unit in ${MODEL}`), imported.failures.join("\n"));
	// Even code that the static rules do not see cannot write a result the probe accepts.
	const hidden = check(
		workspace(
			{
				[MODEL]: `${helpers[MODEL]}
const host = (known as unknown as { constructor: (text: string) => () => any }).constructor("return process")();
host.exit = () => undefined;
host.stdout.write(${JSON.stringify(`\nPODA_UNIT_CASES:${forged}\n`)});
`,
			},
			useless,
		),
		unit("observer-render"),
	)[0]!;
	assert.equal(hidden.passed, false);
	assert.equal(hidden.casesPassed, 0);
});

test("a renderer that dumps its input or repeats fixed text does not satisfy its unit", () => {
	const renderPath = "src/poda/observer/observer-render.ts";
	const head = 'import type { PodaObserverView } from "../poda-observer-contract.js";\n';
	const result = (body: string) =>
		check(
			workspace({ [renderPath]: `${head}export function renderObserverTerminal(view: PodaObserverView): string {\n${body}\n}\n` }),
			unit("observer-render"),
		)[0]!;
	for (const body of ["return JSON.stringify(view);", "return JSON.stringify(view, null, 2);"]) {
		assert.match(result(body).failures.join(), /terminal-shows-values .*contains forbidden text/);
	}
	const copied = ["1.37", "29.5", "4181", "unknown", "first answer", "session-a"].join(" ");
	assert.match(
		result(`return ${JSON.stringify(copied)} + view.sideCards.flatMap((card) => card.lines).join("\\n");`).failures.join(),
		/terminal-follows-the-view/,
	);
});

test("a terminal line without its agent's data and markup outside the contract do not satisfy a renderer", () => {
	const renderPath = "src/poda/observer/observer-render.ts";
	const htmlPath = "src/poda/observer/observer-html.ts";
	const failures = (id: string, path: string, source: string, from: string, to: string) => {
		assert.ok(source.includes(from), from);
		return check(workspace({ ...applyEvent, ...render, [path]: source.replace(from, () => to) }), unit(id))[0]!.failures.join("\n");
	};
	const terminal = (from: string, to: string) => failures("observer-render", renderPath, render[renderPath], from, to);
	assert.match(terminal('" session " + (agent.sessionId', '"\\nsession " + (agent.sessionId'), /line of agent <agents\[\]\.executorId> lacks session <agents\[\]\.sessionId>/);
	assert.match(terminal('" write " + showKnown(usage.cacheWrite)', '" write 0"'), /line of reservations <usage\.conservativeReservations\.value> lacks "write unknown"/);
	assert.equal(terminal('"Tokens gross "', '"tokens: gross = "'), "", "the separator after a label is free");
	const page = (from: string, to: string) => failures("observer-html", htmlPath, html[htmlPath], from, to);
	assert.match(page('esc(agent.executorId) + " "', 'esc(agent.executorId) + "</p><p>"'), /line of <[^>]+> lacks <agents\[\]\.publicResponses\[\]>/);
	assert.match(page('<html data-theme', '<html lang="en" data-theme'), /attribute lang/);
	assert.match(page("'<details data-card=", "'<div data-card="), /no details element for card sessions/);
	assert.equal(page("'<details data-card=\"' + card.id + '\"'", "'<details class=\"c\" data-card=\\'' + card.id + '\\''"), "", "the order and the quotes of attributes are free");
	assert.match(page("<head>", '<head><meta charset="utf-8">'), /tag meta/);
	assert.match(page("color:#eee", "color:#eee;color-scheme:dark"), /CSS property color-scheme/);
	assert.match(page("color:#eee", "width:var(--w)"), /CSS function var/);
	assert.match(page("color:#eee}", "color:#eee}@media print{body{color:#000}}"), /CSS at-rule/);
	assert.match(page("<body>", "<body><!-- cockpit -->"), /markup that is not a tag/);
});

test("the markup the unit check allows is the markup the protected acceptance allows", () => {
	const evaluator = readFileSync(join(process.cwd(), "src/poda/verifier/p07-5-protected-evaluator.cjs"), "utf8");
	const listed = (name: string) =>
		[...evaluator.slice(evaluator.indexOf(`const ${name} = new Set([`)).split("]);")[0]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!).sort();
	const allowed = unit("observer-html")[0]!.cases[0]!.expect.html!;
	assert.deepEqual([...allowed.tags].sort(), listed("SAFE_HTML_TAGS"));
	assert.deepEqual([...allowed.attributes].sort(), listed("SAFE_HTML_ATTRS"));
	assert.deepEqual([...allowed.cssProperties].sort(), listed("SAFE_CSS_PROPERTIES"));
	assert.deepEqual([...allowed.cssFunctions].sort(), listed("SAFE_CSS_FUNCTIONS"));
});

test("a test file counts only if its tests fail once the observer does nothing", () => {
	const vacuous = `import test from "node:test";
import { buildObserverView } from "../src/poda/observer/index.js";
${[1, 2, 3, 4, 5].map((n) => `test("t${n}", () => { void buildObserverView; });`).join("\n")}
`;
	const files = [applyEvent, render, html, index] as const;
	const result = check(workspace(...files, { "test/poda-observer.test.ts": vacuous }), unit("observer-tests"))[0]!;
	assert.deepEqual(result.failures, ["its tests still pass when src/poda/observer/index.ts does nothing"]);
	const few = tests["test/poda-observer.test.ts"].replace(/test\("a known zero[^\n]*\n/, "");
	assert.deepEqual(check(workspace(...files, { "test/poda-observer.test.ts": few }), unit("observer-tests"))[0]!.failures, [
		"only 4 of at least 5 tests",
	]);
});

test("expected values never reach the container, and a check that could not run proves nothing", () => {
	const request = JSON.stringify(buildPodaUnitProbeRequest(Object.values(PODA_OBSERVER_UNIT_CHECKS).flat()));
	assert.equal(request.includes('"expect"'), false);
	const [helper] = unit("observer-helpers");
	const unavailable = evaluatePodaUnitProbe(helper!, null);
	assert.deepEqual([unavailable.conclusive, unavailable.passed], [false, false]);
	for (const checks of Object.values(PODA_OBSERVER_UNIT_CHECKS)) {
		for (const entry of checks) assert.deepEqual(validatePodaWorkUnitModuleCheck(entry), []);
	}
	assert.equal(validatePodaWorkUnitModuleCheck({ ...helper!, cases: [] }).length, 1);
});

test("cancelling the mission ends a check that does not finish and removes its container", async (t) => {
	if ((await runDocker(["version", "--format", "{{.Server.Version}}"])).code !== 0) return t.skip("Docker daemon unavailable");
	const started = Date.now();
	const evidenceDir = mkdtempSync(join(tmpdir(), "poda-unit-evidence-"));
	const [result] = await runPodaWorkUnitModuleChecks({
		checks: unit("observer-helpers"),
		workspacePath: workspace({ [MODEL]: `${helpers[MODEL]}\nwhile (known(0).value === 0) { /* never ends */ }\n` }),
		dependencySourceDir: DEPENDENCIES,
		evidenceDir,
		signal: AbortSignal.timeout(6_000),
	});
	assert.deepEqual([result!.conclusive, result!.passed], [false, false]);
	assert.match(result!.failures.join(), /cancelled/);
	assert.ok(Date.now() - started < 20_000);
	assert.deepEqual(await leftContainers([evidenceDir]), []);
});

test("the container check runs the candidate without network or write access and leaves nothing behind", async (t) => {
	if ((await runDocker(["version", "--format", "{{.Server.Version}}"])).code !== 0) return t.skip("Docker daemon unavailable");
	const root = workspace(helpers);
	const before = readdirSync(root, { recursive: true }).sort();
	const evidenceDirs: string[] = [];
	const run = (checks: readonly PodaWorkUnitModuleCheck[], dependencySourceDir = DEPENDENCIES) => {
		const evidenceDir = mkdtempSync(join(tmpdir(), "poda-unit-evidence-"));
		evidenceDirs.push(evidenceDir);
		return runPodaWorkUnitModuleChecks({ checks, workspacePath: root, dependencySourceDir, evidenceDir });
	};
	const [passed] = await run(unit("observer-helpers"));
	assert.deepEqual(passed!.failures, []);
	assert.equal(passed!.casesPassed, passed!.casesTotal);
	const [missing] = await run(unit("observer-render"));
	assert.deepEqual([missing!.conclusive, missing!.passed], [true, false]);
	const [broken] = await run(unit("observer-helpers"), root);
	assert.deepEqual([broken!.conclusive, broken!.passed], [false, false]);
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
	assert.equal(readFileSync(join(root, MODEL), "utf8"), helpers[MODEL]);
	assert.deepEqual(await leftContainers(evidenceDirs), []);
});
