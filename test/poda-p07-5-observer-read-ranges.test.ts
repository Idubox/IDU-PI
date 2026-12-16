import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	PODA_OBSERVER_READ_RANGES,
	buildPodaObserverFirstMissionSpec,
} from "../src/poda/p07-5-first-mission.js";

test("observer work-unit read ranges stay anchored to the real contract files", () => {
	for (const [name, range] of Object.entries(PODA_OBSERVER_READ_RANGES)) {
		const lines = readFileSync(join(process.cwd(), range.file), "utf8").replace(/\r\n/g, "\n").split("\n");
		const first = lines[range.offset - 1] ?? "";
		const last = lines[range.offset + range.limit - 2] ?? "";
		assert.ok(first.startsWith(range.startsWith), `${name}: first line ${range.offset} is "${first}"`);
		assert.ok(last.trimEnd().endsWith(range.endsWith), `${name}: last line ${range.offset + range.limit - 1} is "${last}"`);
	}
});

test("observer read-omission prompts remain valid in a fresh session after a checkpoint transition", () => {
	const spec = buildPodaObserverFirstMissionSpec({
		verifierRepoRoot: process.cwd(),
		approvedRevisionRef: "test-approved",
		approvedRevisionSha: "a".repeat(40),
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		observerAcceptanceArtifactPath: "src/poda/verifier/p07-5-observer-acceptance.cjs",
		observerWorkerArtifactPath: "src/poda/verifier/p07-5-observer-candidate-worker.cjs",
		observerObservationArtifactPath: "src/poda/verifier/p07-5-observer-observation.cjs",
		piPackageDir: "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent",
		dependencySourceDir: join(process.cwd(), "node_modules"),
		workspaceSourceDir: process.cwd(),
		operatorId: "operator-test",
		authorizationReference: "P07.5-FRESH-READ-TEST",
		activation: null,
	});
	const freshSessionClause = /after a fresh-session checkpoint transition no prior read content is held, so read every listed range/i;
	for (const index of [1, 2, 3, 4, 6]) {
		const prompt = spec.turns[index]?.prompt ?? "";
		assert.match(prompt, freshSessionClause, `turn ${index + 1} must remain valid after checkpoint transition`);
		assert.match(prompt, /read offset \d+, limit \d+/, `turn ${index + 1} must still name its bounded read ranges`);
	}
});

test("bounded observer reads are far smaller than the whole files read in R5", () => {
	let rangeBytes = 0;
	for (const range of Object.values(PODA_OBSERVER_READ_RANGES)) {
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
