import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PODA_OBSERVER_READ_RANGES } from "../src/poda/p07-5-first-mission.js";

test("observer work-unit read ranges stay anchored to the real contract files", () => {
	for (const [name, range] of Object.entries(PODA_OBSERVER_READ_RANGES)) {
		const lines = readFileSync(join(process.cwd(), range.file), "utf8").replace(/\r\n/g, "\n").split("\n");
		const first = lines[range.offset - 1] ?? "";
		const last = lines[range.offset + range.limit - 2] ?? "";
		assert.ok(first.startsWith(range.startsWith), `${name}: first line ${range.offset} is "${first}"`);
		assert.ok(last.trimEnd().endsWith(range.endsWith), `${name}: last line ${range.offset + range.limit - 1} is "${last}"`);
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
