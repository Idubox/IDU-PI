import { isDeepStrictEqual } from "node:util";

/** Only serialize input into dispatch.json. Prompts enter the cockpit one at a time. */
export function p053Fixture() {
	return {
		id: "p053-d0-dispatch-v1",
		input: {
			items: [
				{ bin: "C", count: 2 },
				{ bin: "A", count: 1 },
				{ bin: "D", count: 3 },
				{ bin: "A", count: 4 },
			],
			bins: [] as string[],
		},
		turn1: "Edit only dispatch.json. Preserve items. Set bins to distinct bin IDs in first-seen order. Add no fields.",
		turn2: "Edit only dispatch.json. Keep all prior data. Add only manifest: total counts per bin in the agreed order, formatted ID:total separated by | without spaces.",
	};
}

/** Controller-side oracle: compare parsed JSON, never execute worker-controlled code. */
export function verifyP053Stage(stage: 1 | 2, actual: unknown): boolean {
	const expected = {
		items: [
			{ bin: "C", count: 2 },
			{ bin: "A", count: 1 },
			{ bin: "D", count: 3 },
			{ bin: "A", count: 4 },
		],
		bins: ["C", "A", "D"],
	};
	if (stage === 1) return isDeepStrictEqual(actual, expected);
	return stage === 2 && isDeepStrictEqual(actual, { ...expected, manifest: "C:2|A:5|D:3" });
}
