#!/usr/bin/env node
/**
 * PODA P07-A offline readiness command.
 *
 * Runs only deterministic scripted transports against the real PODA route,
 * backpack/compiler, session, verifier, shadow and quota control-plane paths.
 * It performs zero experimental generative calls and does not authorize live
 * execution (which remains blocked by unknown CommandCode model revision).
 */
import { resolve } from "node:path";
import { runP07OfflineReadiness } from "../../dist/src/poda/p07-runner.js";

const rootDir = process.argv[2] ? resolve(process.argv[2]) : undefined;
const result = await runP07OfflineReadiness({ rootDir });

console.log(
	JSON.stringify(
		{
			runId: result.runId,
			offlineReadinessPassed: result.offlineReadinessPassed,
			readyForLiveAuthorization: result.readyForLiveAuthorization,
			liveExecutionBlocked: result.liveExecutionBlocked,
			liveBlockedReasons: result.liveBlockedReasons,
			policyVersion: result.policyVersion,
			runs: result.runs.map((r) => ({
				taskId: r.taskId,
				profileId: r.profileId,
				order: r.orderIndex,
				verdict: r.verification.verdict,
				skillDelivered: r.turns[1]?.skillObservation?.skillPresent ?? null,
				shadowActions: r.p07ShadowProposals.map((p) => p.action),
				checksAllPassed: Object.values(r.checks).every(Boolean),
			})),
			scenarios: {
				assistanceHelps: result.scenarios.assistance_helps.scenarioLabel,
				assistanceHurts: result.scenarios.assistance_hurts.scenarioLabel,
				insufficientEvidence: result.scenarios.insufficient_evidence.passed,
				lateDefect: result.scenarios.late_defect.appendOnly,
				mandatoryRemovalRejected: result.scenarios.mandatory_capability_removal_rejected.passed,
				modelRevisionHandling: result.scenarios.model_revision_change.passed,
				identicalProfilesRejected: result.scenarios.materially_identical_profiles_rejected.passed,
			},
			reversionPassed: result.reversion.passed,
			blockUsage: result.blockUsage,
			budgetViolations: result.budgetViolations,
			failures: result.failures,
			artifactsDir: result.artifacts.artifactsDir,
		},
		null,
		2,
	),
);

if (!result.offlineReadinessPassed) process.exitCode = 1;
