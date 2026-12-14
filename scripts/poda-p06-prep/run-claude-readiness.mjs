#!/usr/bin/env node
/**
 * P06-CLAUDE offline preparation validation: exercises the new multi-turn D0
 * mission fixture, external modifications, reference solution and independent
 * deterministic verifier for both arms with zero generative calls.
 * Does not run live preflight, Claude inference, or automatic renewal execution.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { runP06ClaudeOfflineReadiness } from "../../dist/src/poda/p06-claude-runner.js";

const rootArg = process.argv[2];
const rootDir = rootArg && rootArg.trim() ? rootArg.trim() : join(homedir(), "poda-runs", "p06-claude-prep");
const result = runP06ClaudeOfflineReadiness({ rootDir });
console.log(
	JSON.stringify(
		{
			readyForAuthorization: result.readyForAuthorization,
			conceptualName: result.conceptualName,
			policyVersion: result.policyVersion,
			targetBlockRunId: result.targetBlockRunId,
			offlineSimulation: result.offlineSimulation,
			experimentalGenerativeCalls: result.experimentalGenerativeCalls,
			claudeExperimentalInferenceCalls: result.claudeExperimentalInferenceCalls,
			failures: result.failures,
			runs: result.runs.map((r) => ({
				arm: r.arm,
				executorId: r.executorId,
				passed: r.passed,
				starterVerificationPassed: r.starterVerificationPassed,
				turnsPrepared: r.turnsPrepared,
				externalModificationsApplied: r.externalModificationsApplied,
				verification: {
					passed: r.finalVerification.passed,
					defectsCount: r.finalVerification.defectsCount,
					visibleTestsPassed: r.finalVerification.visibleTestsPassed,
					hiddenVectorResults: r.finalVerification.hiddenVectorResults,
				},
			})),
			engramIsolation: result.engramIsolation.isolated,
			reportPath: result.reportPath,
		},
		null,
		2,
	),
);
process.exit(result.readyForAuthorization ? 0 : 1);
