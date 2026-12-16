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

test("the container check runs the candidate without network or write access and leaves nothing behind", async (t) => {
	if ((await runDocker(["version", "--format", "{{.Server.Version}}"])).code !== 0) return t.skip("Docker daemon unavailable");
	const root = workspace(helpers);
	const before = readdirSync(root, { recursive: true }).sort();
	const run = (checks: readonly PodaWorkUnitModuleCheck[], dependencySourceDir = DEPENDENCIES) =>
		runPodaWorkUnitModuleChecks({
			checks,
			workspacePath: root,
			dependencySourceDir,
			evidenceDir: mkdtempSync(join(tmpdir(), "poda-unit-evidence-")),
		});
	const [passed] = await run(unit("observer-helpers"));
	assert.deepEqual(passed!.failures, []);
	assert.equal(passed!.casesPassed, passed!.casesTotal);
	const [missing] = await run(unit("observer-render"));
	assert.deepEqual([missing!.conclusive, missing!.passed], [true, false]);
	const [broken] = await run(unit("observer-helpers"), root);
	assert.deepEqual([broken!.conclusive, broken!.passed], [false, false]);
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
	assert.equal(readFileSync(join(root, MODEL), "utf8"), helpers[MODEL]);
	const left = await runDocker(["ps", "-aq", "--filter", "name=poda-unit-check-"]);
	assert.equal(left.out.trim(), "");
});
