#!/usr/bin/env node
/**
 * PODA P04.3-A Reduced Multi-Provider Anticipatory Shadow Pilot Runner.
 *
 * Strictly executes mandatory preflight first (`runP043APreflight`), excluding any
 * non-compliant provider WITHOUT automatic substitution, retries, or unverified spend.
 * Writes frozen outputs (`SUMMARY.json`) under `--output-dir` keyed by `--run-id`.
 */
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { executeP043APilot } from "../dist/src/poda/p04-3-a-pilot.js";

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const runId = parseArg("--run-id", `P043A-${Date.now()}`);
const outputDir = resolve(parseArg("--output-dir", join(process.cwd(), "tmp-p043a-run")));
const commitRef = parseArg("--commit-ref", (() => {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
})());

mkdirSync(outputDir, { recursive: true });
const summary = await executeP043APilot({
  runId,
  commitRef,
  outputDir,
});

writeFileSync(join(outputDir, "SUMMARY.json"), JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({
  runId: summary.runId,
  commitRef: summary.commitRef,
  processesStarted: summary.processesStarted,
  additionalMonetarySpendUsd: summary.additionalMonetarySpendUsd,
  automaticSubstitutionsCount: summary.automaticSubstitutionsCount,
  eligibleArmIds: summary.preflight.eligibleArmIds,
  excludedArmIds: summary.preflight.excludedArmIds,
  outputDir,
}, null, 2));
