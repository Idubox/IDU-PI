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
import { executeP043A2PiPilot } from "../dist/src/poda/p04-3-a-2-pi-pilot.js";
import { prepareP043A3RevisedPiPilot } from "../dist/src/poda/p04-3-a-3-revised-pilot.js";
import { executeP043A4ValidationPilot } from "../dist/src/poda/p04-3-a-4-validation.js";
import { prepareP043A5RepairValidation } from "../dist/src/poda/p04-3-a-5-repair-validation.js";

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

const pilotMode = parseArg("--pilot", "p043a");
const enableCommandCodeLocal = process.argv.includes("--enable-commandcode-local");
const executeCommandCodeA1A2 = process.argv.includes("--execute-commandcode-a1-a2");
const executePiP1P2 = process.argv.includes("--execute-pi-p1-p2");
const executeP043A4Live = process.argv.includes("--execute-p043a4-live");
const executeP043A5Live = process.argv.includes("--execute-p043a5-live");
const priorP043A4Dir = parseArg("--p043a4-dir", "");

mkdirSync(outputDir, { recursive: true });
if (pilotMode === "p043a5") {
  const summary = await prepareP043A5RepairValidation({
    runId,
    commitRef,
    outputDir,
    priorP043A4EvidenceDir: priorP043A4Dir || null,
    executeLive: executeP043A5Live,
    liveAuthorizationToken: executeP043A5Live ? "EXPLICIT_LIVE_AUTHORIZED" : undefined,
  });
  console.log(JSON.stringify({
    blockId: summary.blockId,
    runId: summary.runId,
    commitRef: summary.commitRef,
    dryRunOnly: summary.dryRunOnly,
    repeatsPriorSixProcesses: summary.repeatsPriorSixProcesses,
    targetUnitId: summary.targetUnitId,
    targetVariantId: summary.targetVariantId,
    preflightEligible: summary.preflight.eligible,
    status: summary.executionTelemetry.status,
    blockingReasons: summary.executionTelemetry.blockingReasons,
    offlineRepairCheck: {
      resolverOk: summary.offlineRepairCheck.resolverOk,
      typeOnlyImportsMatched: summary.offlineRepairCheck.typeOnlyImportsMatched,
      briefContainsTypeOnlyLine: summary.offlineRepairCheck.briefContainsTypeOnlyLine,
      sufficientForMission: summary.offlineRepairCheck.coverageReport.sufficientForMission,
    },
    effectiveTypeOnlyImportsPreservedInPrompt: summary.liveSemanticPreservation.effectiveTypeOnlyImportsPreservedInPrompt,
    verifiedPass: summary.verifiedPass,
    runtimeOutputOk: summary.runtimeOutputOk,
    impactReportOk: summary.impactReportOk,
    processesStarted: summary.processesStarted,
    additionalMonetarySpendUsd: summary.additionalMonetarySpendUsd,
    outputDir,
  }, null, 2));
} else if (pilotMode === "p043a4") {
  const summary = await executeP043A4ValidationPilot({
    runId,
    commitRef,
    outputDir,
    executeLive: executeP043A4Live,
    liveAuthorizationToken: executeP043A4Live ? "EXPLICIT_LIVE_AUTHORIZED" : undefined,
  });
  console.log(JSON.stringify({
    blockId: summary.blockId,
    runId: summary.runId,
    commitRef: summary.commitRef,
    dryRunOnly: summary.dryRunOnly,
    preflightEligible: summary.preflight.eligible,
    resolverPreChecksPassed: summary.resolverPreChecks.allChecksPassed,
    processesStarted: summary.processesStarted,
    cumulativeConservativeGrossTokens: summary.cumulativeConservativeGrossTokens,
    cumulativeConservativeNewTokens: summary.cumulativeConservativeNewTokens,
    cumulativeTurnEndEvents: summary.cumulativeTurnEndEvents,
    additionalMonetarySpendUsd: summary.additionalMonetarySpendUsd,
    unitStatuses: summary.unitResults.map((u) => ({
      blockIndex: u.blockIndex,
      unitId: u.unitId,
      variantId: u.variantId,
      modality: u.modality,
      status: u.status,
      verifiedPass: u.verifiedPass,
      runtimeOutputOk: u.runtimeOutputOk,
      impactReportOk: u.impactReportOk,
    })),
    outputDir,
  }, null, 2));
} else if (pilotMode === "p043a3-pi-v2") {
  const variantId = parseArg("--variant", "v2-shipping-depth5");
  const summary = await prepareP043A3RevisedPiPilot({
    runId,
    commitRef,
    outputDir,
    variantId,
    executeLive: false,
  });
  console.log(JSON.stringify({
    blockId: summary.blockId,
    revisionBoundary: summary.revisionBoundary,
    runId: summary.runId,
    commitRef: summary.commitRef,
    selectedVariantId: summary.selectedVariantId,
    preflightEligible: summary.preflight.eligible,
    billingVerificationOk: summary.billingVerificationOk,
    processesStarted: summary.processesStarted,
    additionalMonetarySpendUsd: summary.additionalMonetarySpendUsd,
    offlineVariantChecks: summary.offlineVariantSelfChecks.map((c) => ({
      variantId: c.variantId,
      invariantValid: c.invariantCheck.valid,
      recommendedAction: c.invariantCheck.recommendedAction,
      matchesExpectedReportSets: c.matchesExpectedReportSets,
      analysisComplete: c.resolverResult.ambiguities.analysisComplete,
    })),
    outputDir,
  }, null, 2));
} else if (pilotMode === "p043a2-pi") {
  const summary = await executeP043A2PiPilot({
    runId,
    commitRef,
    outputDir,
    executeLive: executePiP1P2,
  });
  console.log(JSON.stringify({
    blockId: summary.blockId,
    runId: summary.runId,
    commitRef: summary.commitRef,
    preflightEligible: summary.preflight.eligible,
    processesStarted: summary.processesStarted,
    additionalMonetarySpendUsd: summary.additionalMonetarySpendUsd,
    automaticSubstitutionsCount: summary.automaticSubstitutionsCount,
    armStatuses: summary.armResults.map((r) => ({ armId: r.armId, status: r.status, verifiedPass: r.verifiedPass, executionOk: r.executionOk, timeToFirstObservableEventMs: r.timeToFirstObservableEventMs, latencyMs: r.latencyMs })),
    outputDir,
  }, null, 2));
} else {
  const summary = await executeP043APilot({
    runId,
    commitRef,
    outputDir,
    preflightDeps: enableCommandCodeLocal ? { enableCommandCodeLocalCredential: true } : undefined,
    executeAuthorizedCommandCodeLive: enableCommandCodeLocal && executeCommandCodeA1A2,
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
    armStatuses: summary.armResults.map((r) => ({ armId: r.armId, status: r.status, verifiedPass: r.verifiedPass, executionOk: r.executionOk })),
    outputDir,
  }, null, 2));
}
