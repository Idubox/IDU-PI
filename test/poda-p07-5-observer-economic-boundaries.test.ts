import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
	buildPodaContinuityCheckpoint,
	evaluatePodaContextAdministration,
} from "../src/poda/p07-5-context-administration.js";
import { derivePodaContextUsageObservation } from "../src/poda/p07-5-context-compaction-contract.js";
import {
	PODA_OBSERVER_WORKSPACE_PLAN,
	buildPodaObserverFirstMissionSpec,
} from "../src/poda/p07-5-first-mission.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

const pilotPiPackageDir = (() => {
	try {
		return resolvePilotsPiPackageDir();
	} catch {
		return "<PI_PACKAGE_DIR>";
	}
})();

const spec = buildPodaObserverFirstMissionSpec({
	verifierRepoRoot: process.cwd(),
	approvedRevisionRef: "test-approved",
	approvedRevisionSha: "a".repeat(40),
	candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
	evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
	observerAcceptanceArtifactPath: "src/poda/verifier/p07-5-observer-acceptance.cjs",
	observerWorkerArtifactPath: "src/poda/verifier/p07-5-observer-candidate-worker.cjs",
	observerObservationArtifactPath: "src/poda/verifier/p07-5-observer-observation.cjs",
	piPackageDir: pilotPiPackageDir,
	dependencySourceDir: join(process.cwd(), "node_modules"),
	workspaceSourceDir: process.cwd(),
	operatorId: "operator-test",
	authorizationReference: "P07.5-OBSERVER-BOUNDARY-TEST",
	activation: null,
});
const mandatoryInstructions = spec.contextAdministration?.mandatoryInstructions ?? [];
const contextObservation = derivePodaContextUsageObservation({ latestUsage: null });

function checkpointFor(index: number) {
	const turn = spec.turns[index]!;
	return buildPodaContinuityCheckpoint({
		missionId: spec.missionContract.missionId,
		workUnitId: turn.workUnitId ?? `unit-${index + 1}`,
		objective: spec.missionContract.objective,
		completedWork: [`Completed work units before ${index + 1}`],
		pendingWork: spec.turns.slice(index).map((entry) => `${entry.workUnitId}: pending`),
		fileStates: [
			{
				path: "src/poda/observer/observer-model.ts",
				status: index > 0 ? "added" : "unchanged",
				sha256: "a".repeat(64),
				sizeBytes: 1024,
			},
		],
		mandatoryInstructions,
		evidenceRefs: ["journal:journal.jsonl", "ledger:ledger.json"],
		engramRecovery: { available: false, limitation: "Engram not mounted under P07.5 mission conditions" },
		createdAt: "2026-12-16T00:00:00.000Z",
		checkpointId: `boundary-checkpoint-${index + 1}`,
	});
}

function decisionInput(index: number, plannedBytes: number, budget: {
	maxNewTokens: number;
	settledNewTokens: number;
}) {
	const turn = spec.turns[index]!;
	const checkpoint = checkpointFor(index);
	const promptBytes = Buffer.byteLength(turn.prompt, "utf8");
	const reducedPlannedBytes = promptBytes + Buffer.byteLength(checkpoint.renderedContext, "utf8") + 4096;
	return {
		checkpoint,
		reducedPlannedBytes,
		input: {
			decisionPoint: "before_dispatch" as const,
			workUnit: {
				id: turn.workUnitId ?? `unit-${index + 1}`,
				criterionRef: turn.criterionRef ?? null,
				description: turn.responsibility ?? null,
				minimumOutputTokens: turn.minimumOutputTokens ?? 512,
				mandatoryInstructions,
			},
			contextObservation,
			configuredContextWindowTokens: contextObservation.configuredContextWindowTokens,
			plannedRequestBytes: plannedBytes,
			plannedRequestBytesSource: "previous_broker_body_bytes_plus_prompt_bytes" as const,
			budget: {
				maxGrossTokens: 400_000,
				maxNewTokens: budget.maxNewTokens,
				settledGrossTokens: budget.settledNewTokens,
				settledNewTokens: budget.settledNewTokens,
				pendingReservedGrossTokens: 0,
				pendingReservedNewTokens: 0,
				maxTurns: spec.missionContract.budget.maxTurns,
				turnsUsed: index,
				maxProcesses: spec.missionContract.budget.maxGenerativeProcesses,
				processesUsed: index,
			},
			mandatoryInstructions,
			reducedContextCandidate: {
				kind: "selective_checkpoint_transition" as const,
				plannedRequestBytes: reducedPlannedBytes,
				renderedContext: checkpoint.renderedContext,
				checkpoint,
				minimumOutputTokens: turn.minimumOutputTokens ?? 512,
			},
			engramRecovery: { available: false, limitation: "Engram not mounted under P07.5 mission conditions" },
		},
	};
}

test("observer seven-fragment boundaries select continue, organic reduce_context and controlled stop", () => {
	assert.equal(PODA_OBSERVER_WORKSPACE_PLAN.sourceAllowlist.length > 0, true);
	for (let index = 0; index < 7; index++) {
		const turn = spec.turns[index]!;
		const minimumOutput = turn.minimumOutputTokens ?? 512;
		const promptBytes = Buffer.byteLength(turn.prompt, "utf8");
		const checkpoint = checkpointFor(index);
		const reducedPlannedBytes = promptBytes + Buffer.byteLength(checkpoint.renderedContext, "utf8") + 4096;

		// 1) Continue in the existing session when admission is sufficient.
		const continueInput = decisionInput(index, promptBytes + 4096 + 512, { maxNewTokens: 80_000, settledNewTokens: 0 });
		const continueDecision = evaluatePodaContextAdministration(continueInput.input);
		assert.equal(continueDecision.action, "continue_session", `unit ${index + 1} must continue when admissible`);
		assert.equal(continueDecision.economic.admissible, true);

		// 2) Reduce to checkpoint + fresh session when retained context is inadmissible but checkpoint fits.
		const largePlannedBytes = Math.max(reducedPlannedBytes + 12_000, promptBytes + 22_000 + index * 1000);
		const remainingForReduce = largePlannedBytes + 64 + 128 + minimumOutput - 1;
		assert.equal(remainingForReduce <= 80_000, true);
		const reduceInput = decisionInput(index, largePlannedBytes, {
			maxNewTokens: 80_000,
			settledNewTokens: 80_000 - remainingForReduce,
		});
		const reduceDecision = evaluatePodaContextAdministration(reduceInput.input);
		assert.equal(reduceDecision.action, "reduce_context", `unit ${index + 1} must reduce when continue is inadmissible`);
		assert.equal(reduceDecision.technical.technicalVersusEconomic, "technically_available_economically_inadmissible");
		assert.equal(reduceDecision.economic.admissible, false);
		assert.equal(reduceDecision.reducedContext?.accepted, true);
		assert.equal(reduceDecision.reducedContext?.admission?.admissible, true);
		assert.deepEqual(reduceDecision.reducedContext?.missingMandatoryInstructions, []);
		for (const instruction of mandatoryInstructions) {
			assert.equal(checkpoint.renderedContext.includes(instruction), true);
		}
		assert.match(checkpoint.renderedContext, /authorized paths: src\/poda\/observer\/\*\*/);

		// 3) Stop controlled when neither continuing nor the reduced checkpoint candidate is admissible.
		const remainingForStop = reducedPlannedBytes + 64 + 128 + minimumOutput - 1;
		const stopInput = decisionInput(index, largePlannedBytes, {
			maxNewTokens: 80_000,
			settledNewTokens: 80_000 - remainingForStop,
		});
		const stopDecision = evaluatePodaContextAdministration(stopInput.input);
		assert.equal(stopDecision.action, "stop", `unit ${index + 1} must stop controlled when no alternative is viable`);
		assert.equal(stopDecision.executableNow, true);
		assert.equal(stopDecision.reducedContext?.accepted, false);
		assert.equal(stopDecision.reducedContext?.admission?.admissible, false);
		assert.ok(stopDecision.reducedContext?.reasons.includes("reduced_context_still_inadmissible"));
	}

	// All prompts with conditional read-omission remain correct after a fresh-session transition.
	for (const index of [1, 2, 3, 4, 6]) {
		const prompt = spec.turns[index]!.prompt;
		assert.match(prompt, /after a fresh-session checkpoint transition no prior read content is held, so read every listed range/i);
		assert.match(prompt, /read offset \d+, limit \d+/);
	}
});
