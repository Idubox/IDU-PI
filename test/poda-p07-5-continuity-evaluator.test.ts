import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EVALUATOR = join(process.cwd(), "scripts", "poda-p07-5", "evaluate-economic-continuity-evidence.mjs");
const LINES = [
	"PART_A: status=partial; unit=continuity-part-a; output=continuity-output.txt",
	"PROGRESS: completed=PART_A; pending=PART_B,CONTINUITY_OK",
	"PART_B: status=complete; unit=continuity-final; preserved=PART_A",
	"CONTINUITY_OK: final=true; preserved=PART_A,PART_B",
];

interface EvidenceOptions {
	sessions?: [string, string];
	cachedEvidence?: string;
	ceilingDelta?: number;
}

function request(ordinal: number, bodyBytes: number, options: EvidenceOptions) {
	return {
		requestOrdinal: ordinal,
		admission: {
			bodyBytes,
			decision: "admitted",
			reason: null,
			inputAdmission: {
				known: true,
				bytes: bodyBytes,
				ceiling: bodyBytes + 64 + (options.ceilingDelta ?? 0),
				templateOverheadTokens: 64,
				verifiedUpperBound: false,
			},
		},
		usage: { cacheEvidence: { cached: options.cachedEvidence ?? "observed_positive" } },
		termination: "completed_with_tool_action",
	};
}

function criterion(id: string, bytes: number) {
	return {
		criterionId: id,
		passed: true,
		note: "partial_unit_criterion_not_final_acceptance",
		checks: [{ path: "continuity-output.txt", exists: true, bytes, containsText: true }],
	};
}

function runEvaluator(options: EvidenceOptions = {}) {
	const root = mkdtempSync(join(tmpdir(), "poda-continuity-evaluator-"));
	try {
		const missionDir = join(root, "mission");
		const workspace = join(missionDir, "workspace");
		mkdirSync(workspace, { recursive: true });
		writeFileSync(join(workspace, "continuity-output.txt"), `${LINES.join("\n")}\n`);
		const [sessionA, sessionB] = options.sessions ?? ["s-1", "s-1"];
		const formula = { maxNewTokens: 15000, settledNewTokens: 2195, reservedNewTokens: 0, inputCeilingTokens: 9998, safetyMarginTokens: 128, result: 2679 };
		const decision = {
			action: "continue_session",
			technical: { technicalVersusEconomic: "technically_available_economically_admissible", inputCeilingTokens: 9998 },
			economic: { admissible: true, admissibleOutputNew: 2679, minimumOutputTokens: 512, request7Formula: formula },
		};
		const journal = [
			{ type: "turn_started", data: { turn: 2, promptBytes: 100 } },
			{ type: "tool_event", data: { turn: 1, toolName: "write", path: "continuity-output.txt", isError: false } },
			{ type: "tool_event", data: { turn: 2, toolName: "edit", path: "continuity-output.txt", isError: false } },
			{ type: "controller_decision", data: { turn: 2, mechanism: "existing_session" } },
			{ type: "session", data: { turn: 2, sessionId: sessionB, event: "resumed" } },
		];
		const journalPath = join(missionDir, "journal.jsonl");
		writeFileSync(journalPath, journal.map((event) => JSON.stringify(event)).join("\n"));
		const result = {
			missionId: "m",
			status: "completed",
			verification: { passed: true },
			pellizco: { status: "independent_verdict_pass" },
			authorization: { operatorId: "operator", authorizationReference: "REF", runId: "run", accepted: true },
			contextAdministration: { decisions: [decision, decision], checkpoints: [] },
			turns: [
				{ turnNumber: 1, nativeSessionId: sessionA, requestTelemetry: [request(1, 8942, options), request(2, 9403, options)], partialCriteria: [criterion("continuity-unit-1-part-a", 134)] },
				{ turnNumber: 2, nativeSessionId: sessionB, requestTelemetry: [request(1, 10138, options), request(2, 10738, options)], partialCriteria: [criterion("continuity-unit-2-final", 250)] },
			],
			ledger: { usage: { turnsStarted: 2, generativeProcesses: 2, grossTokens: 8942, newTokens: 2798, wallClockMs: 18125, nativeActivityEvents: 6, additionalUsd: 0 }, capViolations: [] },
			broker: { upstreamMode: "real_provider", realProviderCalls: 4 },
			isolation: { hostFallbackUsed: false, realCredentialsInWorker: false, leftoversFound: false },
			cleanup: { effective: true, leftoversFound: false },
			containers: [{ containerRemoved: true }],
			causalRecoveryLedger: { terminalConditions: [{ immediateCause: { kind: "criteria_satisfied" } }], errors: [] },
			journalPath,
		};
		const resultPath = join(missionDir, "mission-result.json");
		writeFileSync(resultPath, JSON.stringify(result));
		const outputPath = join(root, "summary.json");
		const run = spawnSync(process.execPath, [EVALUATOR], {
			encoding: "utf8",
			env: {
				...process.env,
				PODA_EVIDENCE_RESULT: resultPath,
				PODA_EVIDENCE_MISSION_DIR: missionDir,
				PODA_EVIDENCE_WORKSPACE: workspace,
				PODA_EVIDENCE_OUTPUT: outputPath,
				PODA_EVIDENCE_OPERATOR: "operator",
				PODA_EVIDENCE_AUTH_REF: "REF",
				PODA_EVIDENCE_RUN_ID: "run",
			},
		});
		const summary = JSON.parse(readFileSync(outputPath, "utf8")) as {
			status: string;
			checks: Record<string, boolean | string>;
			failures: Array<{ check: string }>;
			notExercised: Array<{ check: string }>;
			outcomes: Record<string, boolean | string>;
		};
		return { exitCode: run.status, summary };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("valid continue_session trajectory with real cache use is not a failure but does not verify reduce_context", () => {
	const { exitCode, summary } = runEvaluator();
	assert.equal(exitCode, 2);
	assert.equal(summary.status, "POST_RUN_EVIDENCE_PASS_HYPOTHESIS_NOT_EXERCISED");
	assert.deepEqual(summary.failures, []);
	assert.equal(summary.checks.cache_evidence_observed_without_future_cache_discount, true);
	assert.equal(summary.checks.alternate_continue_session_admissible_and_formula_reproducible, true);
	assert.equal(summary.checks.alternate_existing_session_continuity_observed, true);
	assert.equal(summary.checks.fresh_session_transition_observed, "not_exercised");
	assert.equal(summary.checks.checkpoint_preserved_provenance_hashes_and_mandatory_instructions, "not_exercised");
	assert.equal(summary.outcomes.functionalSuccess, true);
	assert.equal(summary.outcomes.reduceContextTransition, "not_exercised");
	assert.ok(summary.notExercised.length >= 5);
});

test("a different native session without checkpoint evidence still fails every strict transition check", () => {
	const { exitCode, summary } = runEvaluator({ sessions: ["s-1", "s-2"] });
	assert.equal(exitCode, 1);
	assert.equal(summary.status, "POST_RUN_EVIDENCE_FAIL");
	const failed = summary.failures.map((failure) => failure.check);
	assert.ok(failed.includes("decision_sequence_continue_then_reduce"));
	assert.ok(failed.includes("checkpoint_preserved_provenance_hashes_and_mandatory_instructions"));
	assert.deepEqual(summary.notExercised, []);
});

test("a future cache discount in admission or an absent cache field is still rejected", () => {
	const discounted = runEvaluator({ ceilingDelta: -500 });
	assert.equal(discounted.exitCode, 1);
	assert.ok(discounted.summary.failures.some((failure) => failure.check === "cache_evidence_observed_without_future_cache_discount"));
	const absent = runEvaluator({ cachedEvidence: "field_absent_unknown" });
	assert.equal(absent.exitCode, 1);
	assert.ok(absent.summary.failures.some((failure) => failure.check === "cache_evidence_observed_without_future_cache_discount"));
});
