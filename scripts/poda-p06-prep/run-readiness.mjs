#!/usr/bin/env node
/**
 * P06-A offline readiness validation: exercises both arms of both D0 task pairs
 * through the real route plumbing with scripted transports (zero generative calls).
 * Does not run P06-A live and does not call model/quota network APIs.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { runP06OfflineReadiness } from "../../dist/src/poda/p06-runner.js";

const rootArg = process.argv[2];
const rootDir = rootArg && rootArg.trim() ? rootArg.trim() : join(homedir(), "poda-runs", "p06-a-prep");
const result = await runP06OfflineReadiness({ rootDir });
console.log(
	JSON.stringify(
		{
			readyForAuthorization: result.readyForAuthorization,
			offlineSimulation: result.offlineSimulation,
			experimentalGenerativeCalls: result.experimentalGenerativeCalls,
			policyVersion: result.policyVersion,
			failures: result.failures,
			runs: result.runs.map((r) => ({
				taskId: r.taskId,
				arm: r.arm,
				executorId: r.executorId,
				passed: r.passed,
				usage: r.usage,
			})),
			engramIsolation: result.engramIsolation.isolated,
			reportPath: result.reportPath,
		},
		null,
		2,
	),
);
process.exit(result.readyForAuthorization ? 0 : 1);
