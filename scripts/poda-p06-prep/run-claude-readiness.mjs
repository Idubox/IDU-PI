#!/usr/bin/env node
/**
 * P06-CLAUDE v2 offline readiness and blocker validation:
 * fixture checks, offline three-turn route simulation through both arms,
 * isolation negative checks, policy v2 budget checks and model-revision record.
 * Zero generative calls, no live preflight, no Claude inference, no automatic
 * execution on quota renewal.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { runP06ClaudeOfflineReadiness } from "../../dist/src/poda/p06-claude-runner.js";

const rootArg = process.argv[2];
const rootDir = rootArg && rootArg.trim() ? rootArg.trim() : join(homedir(), "poda-runs", "p06-claude-prep-v2");
const result = await runP06ClaudeOfflineReadiness({ rootDir });
console.log(
	JSON.stringify(
		{
			fixtureReady: result.fixtureReady,
			offlineIntegrationReady: result.offlineIntegrationReady,
			liveExecutionReady: result.liveExecutionReady,
			liveAuthorized: result.liveAuthorized,
			readyForAuthorization: result.readyForAuthorization,
			conceptualName: result.conceptualName,
			policyVersion: result.policyVersion,
			targetBlockRunId: result.targetBlockRunId,
			offlineSimulation: result.offlineSimulation,
			experimentalGenerativeCalls: result.experimentalGenerativeCalls,
			claudeExperimentalInferenceCalls: result.claudeExperimentalInferenceCalls,
			failures: result.failures,
			authorizationBlockers: result.authorizationBlockers,
			integrationPassed: result.offlineIntegration.passed,
			runs: result.offlineIntegration.runs.map((r) => ({
				arm: r.arm,
				executorId: r.executorId,
				passed: r.passed,
				turnsExecuted: r.turnsExecuted,
				nativeSessionPersisted: r.nativeSessionPersisted,
				verificationExecutions: r.verificationExecutions,
				usage: {
					grossTokens: r.usage.grossTokens,
					newTokens: r.usage.newTokens,
					generativeProcesses: r.usage.generativeProcesses,
					turns: r.usage.turns,
					modelCallsObserved: r.usage.modelCallsObserved,
				},
				budgetViolations: r.budgetViolations,
			})),
			verifierIsolationPassed: result.isolationNegativeChecks.verifierSandbox.passed,
			credentialIsolationPassed: result.isolationNegativeChecks.credentialEnv.passed,
			reportPath: result.reportPath,
		},
		null,
		2,
	),
);
process.exit(result.fixtureReady && result.offlineIntegrationReady ? 0 : 1);
