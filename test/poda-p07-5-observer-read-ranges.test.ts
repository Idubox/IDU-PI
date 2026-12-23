import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	PODA_OBSERVER_READ_RANGES,
	buildPodaObserverFirstMissionSpec,
} from "../src/poda/p07-5-first-mission.js";
import { readPodaWorkingContext } from "../src/poda/p07-5-working-context.js";
import { OBSERVER_UNIT_FILES } from "./fixtures/poda-observer-units.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

const pilotPiPackageDir = (() => {
	try {
		return resolvePilotsPiPackageDir();
	} catch {
		return "<PI_PACKAGE_DIR>";
	}
})();

test("observer work-unit read ranges stay anchored to the real contract files", () => {
	for (const [name, range] of Object.entries(PODA_OBSERVER_READ_RANGES)) {
		const lines = readFileSync(join(process.cwd(), range.file), "utf8").replace(/\r\n/g, "\n").split("\n");
		const first = lines[range.offset - 1] ?? "";
		const last = lines[range.offset + range.limit - 2] ?? "";
		assert.ok(first.startsWith(range.startsWith), `${name}: first line ${range.offset} is "${first}"`);
		assert.ok(last.trimEnd().endsWith(range.endsWith), `${name}: last line ${range.offset + range.limit - 1} is "${last}"`);
	}
});

const CONTRACT = "src/poda/poda-observer-contract.ts";
const MODEL = "src/poda/observer/observer-model.ts";

const observerSpec = () =>
	buildPodaObserverFirstMissionSpec({
		verifierRepoRoot: process.cwd(),
		approvedRevisionRef: "test-approved",
		approvedRevisionSha: "a".repeat(40),
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		observerAcceptanceArtifactPath: "src/poda/verifier/p07-5-observer-acceptance.cjs",
		observerWorkerArtifactPath: "src/poda/verifier/p07-5-observer-candidate-worker.cjs",
		observerObservationArtifactPath: "src/poda/verifier/p07-5-observer-observation.cjs",
		piPackageDir: pilotPiPackageDir,
		dependencySourceDir: join(process.cwd(), "node_modules"),
		workspaceSourceDir: process.cwd(),
		operatorId: "operator-test",
		authorizationReference: "P07.5-FRESH-READ-TEST",
		activation: null,
	});

test("observer read-omission prompts remain valid in a fresh session after a checkpoint transition", () => {
	const spec = observerSpec();
	const freshSessionClause = /after a fresh-session checkpoint transition no prior read content is held, so read every listed range that is not included below as recovered context/i;
	for (const index of [1, 2, 3, 4, 6]) {
		const prompt = spec.turns[index]?.prompt ?? "";
		assert.match(prompt, freshSessionClause, `turn ${index + 1} must remain valid after checkpoint transition`);
		assert.match(prompt, /read offset \d+, limit \d+/, `turn ${index + 1} must still name its bounded read ranges`);
	}
});

/** What each prompt asks for that only the contract or an earlier unit defines, and where it is. */
const NEEDED: Readonly<Record<string, readonly (readonly [file: string, text: string])[]>> = {
	"observer-build-view": [
		[CONTRACT, "PODA_OBSERVER_SIDE_CARD_IDS = Object.freeze(["],
		[CONTRACT, "export type PodaObserverKnown<T>"],
		[CONTRACT, "export interface PodaObserverView "],
		[CONTRACT, "`buildObserverView(input)` copies known values"],
		[MODEL, "export function knownOrUnknown"],
	],
	"observer-apply-event": [
		[CONTRACT, "export interface PodaObserverView "],
		[CONTRACT, "`applyJournalEvent(view, event)` is pure"],
		["src/poda/poda-event-journal.ts", "export interface PodaJournalEvent"],
		[MODEL, "export function knownOrUnknown"],
	],
	"observer-render": [[CONTRACT, "export interface PodaObserverView "], [CONTRACT, "Each required side card has a non-empty title"], [CONTRACT, "terminal output includes each side card's lines verbatim"], [CONTRACT, "Terminal and HTML renderers expose"], [CONTRACT, "PODA_OBSERVER_VISUAL_SPECIFICATION ="]],
	"observer-html": [[CONTRACT, "export interface PodaObserverView "], [CONTRACT, "in unambiguous field-label/value"], [CONTRACT, "The observer is passive"], [CONTRACT, "HTML safety: every dynamic text value"], [CONTRACT, "PODA_OBSERVER_HTML_THEME_ATTRIBUTE ="]],
	"observer-tests": [[CONTRACT, "export interface PodaObserverView "], [CONTRACT, "export interface PodaObserverInput "], [CONTRACT, "in unambiguous field-label/value"], [CONTRACT, "`applyJournalEvent(view, event)` is pure"], ["src/poda/poda-event-journal.ts", "export interface PodaJournalEvent"]],
};

/** The file that a unit writes on its own: it exists only after a pause in the middle of the unit. */
const OWN_FILE: Readonly<Record<string, string>> = {
	"observer-render": "src/poda/observer/observer-render.ts",
	"observer-html": "src/poda/observer/observer-html.ts",
	"observer-tests": "test/poda-observer.test.ts",
};

test("a unit with its own file gets it unfinished after its contract, and is told to finish it", () => {
	const workspace = mkdtempSync(join(tmpdir(), "poda-unit-own-file-"));
	mkdirSync(dirname(join(workspace, CONTRACT)), { recursive: true });
	cpSync(join(process.cwd(), CONTRACT), join(workspace, CONTRACT));
	for (const [unit, path] of Object.entries(OWN_FILE)) {
		const turn = observerSpec().turns.find((entry) => entry.workUnitId === unit)!;
		assert.deepEqual(turn.workingContext!.at(-1), { path });
		// Whether the file exists is a fact that the controller adds; the prompt does not make the model look.
		assert.doesNotMatch(turn.prompt, /already exists, an earlier session/);
		assert.equal(turn.prompt.includes(`${path} (whole file)`), false, "a first session must not try to read it");
		mkdirSync(dirname(join(workspace, path)), { recursive: true });
		writeFileSync(join(workspace, path), "export const half = 1;\n");
		assert.equal(readPodaWorkingContext(workspace, turn.workingContext!).excerpts.at(-1)!.text.trim(), "export const half = 1;");
	}
});

test("every unit can start alone: its own list holds all that its prompt asks for, as in observer step 01", () => {
	const workspace = mkdtempSync(join(tmpdir(), "poda-unit-context-"));
	for (const path of [CONTRACT, "src/poda/poda-event-journal.ts"]) {
		mkdirSync(dirname(join(workspace, path)), { recursive: true });
		cpSync(join(process.cwd(), path), join(workspace, path));
	}
	mkdirSync(dirname(join(workspace, MODEL)), { recursive: true });
	writeFileSync(join(workspace, MODEL), OBSERVER_UNIT_FILES.helpers[MODEL]!);
	for (const [unit, needed] of Object.entries(NEEDED)) {
		const turn = observerSpec().turns.find((entry) => entry.workUnitId === unit)!;
		const context = readPodaWorkingContext(workspace, turn.workingContext!);
		const own = OWN_FILE[unit];
		assert.deepEqual(context.unavailable.map((entry) => entry.path), own ? [own] : [], unit);
		for (const [path, text] of needed) {
			assert.ok(context.excerpts.some((excerpt) => excerpt.path === path && excerpt.text.includes(text)), `${unit} does not read: ${text}`);
		}
		for (const range of turn.workingContext!) {
			if (range.path === own) continue;
			assert.ok(turn.prompt.includes(range.offset ? `${range.path} (read offset ${range.offset}, limit ${range.limit})` : `${range.path} (whole file)`), `${unit} does not name ${range.path}`);
		}
	}
});

test("bounded observer reads are far smaller than the whole files read in R5", () => {
	let rangeBytes = 0;
	// The model units read one range that replaces the view types and the event rules.
	const { modelContract: _model, testContract: _tests, renderRules: _render, knownType: _known, viewRoot: _view, cardRules: _cards, cardIds: _ids, htmlSafety: _safety, inputType: _input, ...disjoint } = PODA_OBSERVER_READ_RANGES;
	for (const range of Object.values(disjoint)) {
		const lines = readFileSync(join(process.cwd(), range.file), "utf8").replace(/\r\n/g, "\n").split("\n");
		rangeBytes += Buffer.byteLength(lines.slice(range.offset - 1, range.offset - 1 + range.limit).join("\n"), "utf8");
	}
	const wholeFiles =
		readFileSync(join(process.cwd(), "src/poda/poda-observer-contract.ts")).length +
		readFileSync(join(process.cwd(), "src/poda/poda-event-journal.ts")).length +
		readFileSync(join(process.cwd(), "docs/poda/poda-mission-contract.md")).length;
	// The unit-1 slice alone must stay small: it is retained in every later request.
	const foundation = PODA_OBSERVER_READ_RANGES.foundation;
	const foundationBytes = Buffer.byteLength(
		readFileSync(join(process.cwd(), foundation.file), "utf8").split("\n").slice(foundation.offset - 1, foundation.offset - 1 + foundation.limit).join("\n"),
		"utf8",
	);
	assert.ok(foundationBytes < 4000, `foundation slice is ${foundationBytes} bytes`);
	assert.ok(rangeBytes < wholeFiles, `all ranges ${rangeBytes} B vs whole files ${wholeFiles} B`);
});
