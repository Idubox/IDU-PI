#!/usr/bin/env node
/**
 * P06-A live preflight (read-only, zero model inferences, zero workers).
 * Checks versions, accounts, billing/subscription/model availability, fresh quotas,
 * reserves/block margins and frozen policy gates. Does not execute any task-run.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { runP06LivePreflight } from "../../dist/src/poda/p06-runner.js";

const rootArg = process.argv[2];
const rootDir = rootArg && rootArg.trim() ? rootArg.trim() : join(homedir(), "poda-runs", "p06-a-prep");
const out = await runP06LivePreflight(rootDir);
console.log(
	JSON.stringify(
		{
			passed: out.evaluation.passed,
			failures: out.evaluation.failures,
			checks: out.evaluation.checks,
			observedAt: out.observed.observedAt,
			piVersion: out.observed.piVersion,
			codexVersion: out.observed.codexVersion,
			commandCode: out.observed.commandCodeGate,
			codexQuota: out.observed.codexQuota,
			artifactPath: out.artifactPath,
		},
		null,
		2,
	),
);
process.exit(out.evaluation.passed ? 0 : 1);
