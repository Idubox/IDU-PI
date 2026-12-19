import test from "node:test";
import assert from "node:assert/strict";
import {
	computePodaDefectSignatureSha256,
	createPodaSupervisedAttemptTracker,
	type PodaSupervisedAttemptSignal,
} from "../src/poda/p07-5-mission-runtime.js";

const R3_DEFECTS = [
	"protected evaluator exited 1",
	"one or more protected commands failed or timed out",
	"required file missing from candidate workspace: src/poda/observer/index.ts",
	"required file missing from candidate workspace: src/poda/observer/observer-model.ts",
	"required file missing from candidate workspace: src/poda/observer/observer-render.ts",
	"required file missing from candidate workspace: src/poda/observer/observer-html.ts",
	"required file missing from candidate workspace: test/poda-observer.test.ts",
	"observer scenario full failed: candidate result not ok: Cannot find module '/workspace/dist/src/poda/observer/index.js'",
	"observer scenario unavailable failed: candidate result not ok: Cannot find module '/workspace/dist/src/poda/observer/index.js'",
	"observer scenario not_mounted failed: candidate result not ok: Cannot find module '/workspace/dist/src/poda/observer/index.js'",
	"observer scenario unknown failed: candidate result not ok: Cannot find module '/workspace/dist/src/poda/observer/index.js'",
];

function signal(overrides: Partial<PodaSupervisedAttemptSignal> = {}): PodaSupervisedAttemptSignal {
	return {
		executorOk: true,
		verificationExecuted: true,
		verifiedPass: false,
		defectsCount: R3_DEFECTS.length,
		defectNotes: R3_DEFECTS,
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: "workspace-sha-r3",
		maxOutputTokensPerRequest: 512,
		lastAssistantStopReason: "stop",
		lastAssistantRawStopReason: "stop",
		lastAssistantFinishReason: null,
		assistantVisibleTextBytes: 12,
		observedReasoningTokens: 0,
		observedOutputTokens: 64,
		toolCallEventsObserved: 0,
		configFingerprintSha256: "config-r3",
		...overrides,
	};
}

test("Phase B R3 fixture: first reads then length/no action/same defects stops before another dispatch", () => {
	const tracker = createPodaSupervisedAttemptTracker();
	const first = tracker.evaluateAttempt(signal({
		lastAssistantStopReason: "length",
		lastAssistantRawStopReason: "length",
		assistantVisibleTextBytes: 0,
		observedReasoningTokens: 512,
		observedOutputTokens: 512,
		toolCallEventsObserved: 5,
	}));
	assert.equal(first.processSuccess, true);
	assert.equal(first.functionalSuccess, false);
	assert.equal(first.verifiableProgress, false);
	assert.equal(first.generationLimitExhausted, false);
	assert.equal(first.stagnationStreak, 1);
	assert.equal(first.stopReason, null);

	const second = tracker.evaluateAttempt(signal({
		lastAssistantStopReason: "length",
		lastAssistantRawStopReason: "length",
		assistantVisibleTextBytes: 0,
		observedReasoningTokens: 512,
		observedOutputTokens: 512,
		toolCallEventsObserved: 0,
	}));
	assert.equal(second.processSuccess, true);
	assert.equal(second.functionalSuccess, false);
	assert.equal(second.verifiableProgress, false);
	assert.equal(second.generationLimitExhausted, true);
	assert.equal(second.stagnationStreak, 2);
	assert.equal(second.stopReason, "generation_limit_exhausted");
});

test("Phase B two consecutive attempts without verifiable progress and same defects stop with no_verifiable_progress", () => {
	const tracker = createPodaSupervisedAttemptTracker();
	const first = tracker.evaluateAttempt(signal({
		assistantVisibleTextBytes: 40,
		lastAssistantStopReason: "stop",
	}));
	assert.equal(first.verifiableProgress, false);
	assert.equal(first.stagnationStreak, 1);
	assert.equal(first.stopReason, null);
	const second = tracker.evaluateAttempt(signal({
		assistantVisibleTextBytes: 40,
		lastAssistantStopReason: "stop",
	}));
	assert.equal(second.verifiableProgress, false);
	assert.equal(second.stagnationStreak, 2);
	assert.equal(second.generationLimitExhausted, false);
	assert.equal(second.stopReason, "no_verifiable_progress");
});

test("Phase B identical write is not progress; effective content changes are progress", () => {
	const tracker = createPodaSupervisedAttemptTracker();
	const identicalWrite1 = tracker.evaluateAttempt(signal({
		changedFiles: [],
		mutatingToolSuccesses: 1,
	}));
	assert.equal(identicalWrite1.effectiveContentChange, false);
	assert.equal(identicalWrite1.verifiableProgress, false);
	assert.equal(identicalWrite1.stagnationStreak, 1);
	const identicalWrite2 = tracker.evaluateAttempt(signal({
		changedFiles: [],
		mutatingToolSuccesses: 1,
	}));
	assert.equal(identicalWrite2.verifiableProgress, false);
	assert.equal(identicalWrite2.stagnationStreak, 2);
	assert.equal(identicalWrite2.stopReason, "no_verifiable_progress");

	const tracker2 = createPodaSupervisedAttemptTracker();
	const changed1 = tracker2.evaluateAttempt(signal({
		changedFiles: ["src/poda/observer/index.ts"],
		mutatingToolSuccesses: 1,
	}));
	assert.equal(changed1.effectiveContentChange, true);
	assert.equal(changed1.verifiableProgress, true);
	assert.equal(changed1.stagnationStreak, 0);
	assert.equal(changed1.stopReason, null);
});

test("Phase B legitimate evolution and success do not trigger premature stops", () => {
	const tracker = createPodaSupervisedAttemptTracker();
	const first = tracker.evaluateAttempt(signal({
		changedFiles: ["src/poda/observer/index.ts"],
		mutatingToolSuccesses: 1,
		defectNotes: ["defect-a", "defect-b"],
		defectsCount: 2,
	}));
	assert.equal(first.verifiableProgress, true);
	assert.equal(first.stagnationStreak, 0);
	assert.equal(first.stopReason, null);
	const second = tracker.evaluateAttempt(signal({
		changedFiles: [],
		mutatingToolSuccesses: 0,
		defectNotes: ["defect-a"],
		defectsCount: 1,
	}));
	assert.equal(second.defectsChanged, true);
	assert.equal(second.defectsReduced, true);
	assert.equal(second.verifiableProgress, true);
	assert.equal(second.stagnationStreak, 0);
	assert.equal(second.stopReason, null);
	const passed = tracker.evaluateAttempt(signal({
		verifiedPass: true,
		defectNotes: [],
		defectsCount: 0,
	}));
	assert.equal(passed.processSuccess, true);
	assert.equal(passed.functionalSuccess, true);
	assert.equal(passed.stagnationStreak, 0);
	assert.equal(passed.stopReason, "criteria_satisfied");
});

test("Phase B duplicate corrective prompt is blocked only for unchanged state, config and defect signature", () => {
	const tracker = createPodaSupervisedAttemptTracker();
	const assessment = tracker.evaluateAttempt(signal());
	assert.equal(assessment.stopReason, null);
	const promptSha = "a".repeat(64);
	assert.equal(tracker.isDuplicateCorrectivePrompt(promptSha, "config-r3"), false);
	tracker.recordCorrectivePrompt(promptSha, "config-r3");
	assert.equal(tracker.isDuplicateCorrectivePrompt(promptSha, "config-r3"), true);
	assert.equal(tracker.isDuplicateCorrectivePrompt(promptSha, "config-new"), false);
	tracker.evaluateAttempt(signal({
		defectNotes: [...R3_DEFECTS, "new-defect"],
		defectsCount: R3_DEFECTS.length + 1,
	}));
	assert.equal(tracker.isDuplicateCorrectivePrompt(promptSha, "config-r3"), false);
});

test("Phase B missing metrics are not invented and do not fabricate generation-limit exhaustion", () => {
	const tracker = createPodaSupervisedAttemptTracker();
	const assessment = tracker.evaluateAttempt(signal({
		lastAssistantStopReason: "length",
		lastAssistantRawStopReason: "length",
		assistantVisibleTextBytes: null,
		toolCallEventsObserved: null,
	}));
	assert.equal(assessment.generationLimitExhausted, false);
	assert.equal(assessment.stopReason, null);
	assert.equal(computePodaDefectSignatureSha256(R3_DEFECTS), computePodaDefectSignatureSha256([...R3_DEFECTS].reverse()));
	assert.notEqual(computePodaDefectSignatureSha256(R3_DEFECTS), computePodaDefectSignatureSha256(["other"]));
});
