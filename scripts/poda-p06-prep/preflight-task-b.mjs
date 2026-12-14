#!/usr/bin/env node
/**
 * P06-B independent block live preflight (read-only, zero model inferences, zero workers).
 * Checks versions, accounts, provider/endpoint/model bindings, credential isolation,
 * billing/subscription availability, fresh quotas, reserves/block margins and frozen
 * Task B policy gates. Does not execute any task-run or authorize live execution.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { runP06TaskBLivePreflight } from "../../dist/src/poda/p06-runner.js";

const rootArg = process.argv[2];
const rootDir = rootArg && rootArg.trim() ? rootArg.trim() : join(homedir(), "poda-runs", "p06-b-prep");
const out = await runP06TaskBLivePreflight(rootDir);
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
			providerAttestation: out.observed.providerAttestation,
			artifactPath: out.artifactPath,
		},
		null,
		2,
	),
);
process.exit(out.evaluation.passed ? 0 : 1);
