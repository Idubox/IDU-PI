#!/usr/bin/env node
/**
 * Figures of a finished PODA mission. It reads mission-result.json, calls no
 * provider and changes no evidence. Build first.
 *
 *   node scripts/poda-p07-5/extract-mission-metrics.mjs --mission-dir <dir> [--output <new file>]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const option = (name) => {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : undefined;
};
try {
	const missionDir = option("--mission-dir");
	if (!missionDir) throw new Error("--mission-dir is required");
	const { buildPodaMissionMetrics } = await import(new URL("../../dist/src/poda/survival/mission-metrics.js", import.meta.url).href);
	const result = JSON.parse(readFileSync(join(resolve(missionDir), "mission-result.json"), "utf8"));
	const metrics = buildPodaMissionMetrics(result, {
		provider: "commandcode",
		account: result.billing?.accountLabel ?? "unknown",
		endpoint: "https://api.commandcode.ai/provider/v1",
		model: "deepseek/deepseek-v4.1-flash",
		effort: "off",
		harness: "pi",
	});
	const text = `${JSON.stringify(metrics, null, 2)}\n`;
	const output = option("--output");
	// "wx": an earlier report is evidence too, so it is never replaced.
	if (output) writeFileSync(resolve(output), text, { flag: "wx" });
	process.stdout.write(text);
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
}
