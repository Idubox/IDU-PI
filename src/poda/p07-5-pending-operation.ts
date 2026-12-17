/**
 * PODA P07.5 - what a work unit still needs, and what a repair has to know.
 *
 * Observer step 03 stopped because one output floor served every operation: the
 * file was already written and only an edit was missing, yet the recovery asked
 * for the output of a whole construction and sent the whole contract again. The
 * controller derives the operation from the deterministic check of the unit, so
 * neither the model nor the prompt can choose a lower floor.
 */
import type { PodaWorkingContextRange } from "./p07-5-working-context.js";

/** Text that one localized edit may hold: the limit that the repair prompts set, and what their output floor pays for. */
export const PODA_LOCALIZED_EDIT_MAX_BYTES = 5_000;

/**
 * `construction`: the file or one of its exports does not exist, most of it is
 * still to be written, or its unit declares no repair.
 * `localized_edit`: the file is there and a bounded part of its behaviour is missing.
 * `correction`: only types, imports or globals are wrong, at a known place.
 * `verification`: nothing is left to generate; the controller checks without inference.
 */
export type PodaPendingOperation = "construction" | "localized_edit" | "correction" | "verification";

export function classifyPodaPendingOperation(input: {
	readonly satisfied: boolean;
	readonly fileExists: boolean;
	/** Failures of the unit check, as `evaluatePodaUnitProbe` writes them. */
	readonly failures: readonly string[];
	/** Text that the file still lacks to reach the size its unit declares; `null` when the unit declares no repair. */
	readonly missingBytes: number | null;
}): PodaPendingOperation {
	if (input.satisfied) return "verification";
	const failed = (pattern: RegExp): boolean => input.failures.some((failure) => pattern.test(failure));
	if (!input.fileExists || input.failures.length === 0 || failed(/^missing export |does not exist$|^check could not run/)) {
		return "construction";
	}
	// Without a declared repair the session continues with the prompt, and so with the floor, of a construction.
	if (input.missingBytes === null) return "construction";
	// Every behaviour case already passes, so the file is complete whatever its size.
	if (input.failures.every((failure) => /^(?:typecheck |import |uses the global )/.test(failure))) return "correction";
	// A stub with the right name is still a construction: a lower floor would cut it.
	return input.missingBytes > PODA_LOCALIZED_EDIT_MAX_BYTES ? "construction" : "localized_edit";
}

/** The unit has a file to keep: the next session edits it. */
export const podaRepairsFile = (operation: PodaPendingOperation | null): boolean =>
	operation === "localized_edit" || operation === "correction";

const quote = (line: string): string => JSON.stringify(line.length > 100 ? `${line.slice(0, 100)}...` : line);

/** Why an edit was refused, or `null` when its old text matches the file exactly once. */
export function explainPodaRejectedEdit(oldText: string, fileText: string): string | null {
	const found = oldText === "" ? 0 : fileText.split(oldText).length - 1;
	if (found === 1) return null;
	if (found > 1) return `its old text appears ${found} times in the file`;
	const fileLines = fileText.split("\n");
	const oldLines = oldText.split("\n");
	for (const [index, line] of oldLines.entries()) {
		// The old text may start or end in the middle of a line.
		const partial = index === 0 || index === oldLines.length - 1;
		if (partial ? fileText.includes(line) : fileLines.includes(line)) continue;
		const same = fileLines.find((entry) => entry.trim() !== "" && entry.trim() === line.trim());
		return same === undefined
			? `this line of its old text is not in the file: ${quote(line)}`
			: `its old text has ${quote(line)} and the file has ${quote(same)}`;
	}
	return "the lines of its old text are in the file, but not together in that order";
}

/** The failures of a check, followed by the lines of the file that they point to. */
export function describePodaDefects(failures: readonly string[], fileText: string): string[] {
	const lines = fileText.split("\n");
	const numbers = new Set(failures.flatMap((failure) => /^typecheck \S+ line (\d+):/.exec(failure)?.[1] ?? []).map(Number));
	return [
		...failures,
		...[...numbers].flatMap((number) => (lines[number - 1]?.trim() ? [`line ${number} of the file is: ${lines[number - 1]!.trim().slice(0, 200)}`] : [])),
	];
}

/** Ranges of the exported declarations of a file whose names appear in the text, with the comment above each one. */
export function podaDeclarationsNamedIn(text: string, path: string, fileText: string): PodaWorkingContextRange[] {
	const names = new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? []);
	const lines = fileText.split("\n");
	return lines.flatMap((line, start) => {
		const declared = /^export (interface|type|const|function) (\w+)/.exec(line);
		if (!declared || !names.has(declared[2]!)) return [];
		let first = start;
		while (first > 0 && /^(?:\/\*\*| \*)/.test(lines[first - 1]!)) first -= 1;
		let last = start;
		const ends = declared[1] === "type" ? /;\s*$/ : /^[}\]]/;
		if (!/;\s*$/.test(line)) do last += 1; while (last < lines.length - 1 && !ends.test(lines[last]!));
		return [{ path, offset: first + 1, limit: last - first + 1 }];
	});
}
