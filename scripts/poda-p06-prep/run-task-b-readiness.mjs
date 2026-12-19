#!/usr/bin/env node
/**
 * P06-B independent block offline readiness validation: exercises Task B PODA then
 * Task B traditional through real route plumbing with scripted transports (zero
 * generative calls). Does not run Task B live and does not repeat Task A.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { runP06TaskBOfflineReadiness } from "../../dist/src/poda/p06-runner.js";

const rootArg = process.argv[2];
const rootDir = rootArg && rootArg.trim() ? rootArg.trim() : join(homedir(), "poda-runs", "p06-b-prep");
const result = await runP06TaskBOfflineReadiness({ rootDir });
console.log(
	JSON.stringify(
		{
			readyForAuthorization: result.readyForAuthorization,
			offlineSimulation: result.offlineSimulation,
			experimentalGenerativeCalls: result.experimentalGenerativeCalls,
			policyVersion: result.policyVersion,
			targetBlockRunId: result.targetBlockRunId,
			failures: result.failures,
			runs: result.runs.map((r) => ({
				taskId: r.taskId,
				arm: r.arm,
				executorId: r.executorId,
				passed: r.passed,
				verification: { verdict: r.verification.verdict, executionsCount: r.verification.executionsCount },
				usage: {
					grossTokens: r.usage.grossTokens,
					newTokens: r.usage.newTokens,
					wallClockMs: r.usage.wallClockMs,
					nativeActivityEvents: r.usage.nativeActivityEvents,
					activity: r.usage.activity,
					cache: {
						semantics: r.usage.cache?.semantics,
						perCallCertainty: r.usage.cache?.perCallCertainty,
						firstCall: r.usage.cache?.firstCall,
						totals: r.usage.cache?.totals,
					},
				},
			})),
			engramIsolation: result.engramIsolation.isolated,
			historicalCorrectionsPath: result.historicalCorrectionsPath,
			reportPath: result.reportPath,
		},
		null,
		2,
	),
);
process.exit(result.readyForAuthorization ? 0 : 1);
