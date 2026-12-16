#!/usr/bin/env node
/**
 * Evaluates one operator-run economic-continuity probe evidence directory.
 *
 * Always writes a complete summary report (including extraction errors) and never
 * turns a functional failure into success. Three separate questions are reported:
 * functional success, constraint compliance and whether the experimental hypothesis
 * (a reduce_context session transition) was actually exercised.
 *
 * Exit codes: 0 = POST_RUN_EVIDENCE_PASS (hypothesis exercised and every strict check
 * passed); 1 = POST_RUN_EVIDENCE_FAIL; 2 = POST_RUN_EVIDENCE_PASS_HYPOTHESIS_NOT_EXERCISED
 * (a valid alternative trajectory: nothing failed, but the transition is NOT verified).
 * If any sign of a transition appears (reduce_context decision, checkpoint, handoff
 * validation or a different native session id) every strict transition check is
 * required and a missing one is a FAIL.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const outputPath = process.env.PODA_EVIDENCE_OUTPUT ?? "";
const resultPath = process.env.PODA_EVIDENCE_RESULT ?? "";
const missionDir = process.env.PODA_EVIDENCE_MISSION_DIR ?? "";
const workspaceDir = process.env.PODA_EVIDENCE_WORKSPACE ?? "";
const expectedOperator = process.env.PODA_EVIDENCE_OPERATOR ?? "";
const expectedAuthRef = process.env.PODA_EVIDENCE_AUTH_REF ?? "";
const expectedRunId = process.env.PODA_EVIDENCE_RUN_ID ?? "";

const expectedLines = [
	"PART_A: status=partial; unit=continuity-part-a; output=continuity-output.txt",
	"PROGRESS: completed=PART_A; pending=PART_B,CONTINUITY_OK",
	"PART_B: status=complete; unit=continuity-final; preserved=PART_A",
	"CONTINUITY_OK: final=true; preserved=PART_A,PART_B",
];

function writeSummary(summary) {
	if (!outputPath) return;
	fs.mkdirSync(path.dirname(outputPath), { recursive: true });
	fs.writeFileSync(outputPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
}

try {
	if (!resultPath || !missionDir || !workspaceDir || !outputPath) {
		throw new Error("missing required evidence paths");
	}
	const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));
	const journalPath = result.journalPath ?? path.join(missionDir, "journal.jsonl");
	if (!fs.existsSync(journalPath)) throw new Error(`mission journal missing: ${journalPath}`);
	const events = fs.readFileSync(journalPath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
	const decisions = result.contextAdministration?.decisions ?? [];
	const checkpointsMeta = result.contextAdministration?.checkpoints ?? [];
	const turns = result.turns ?? [];
	const turn2StartedEvent = events.find((event) => event.type === "turn_started" && event.data?.turn === 2);
	const checks = {};
	const failures = [];
	const check = (name, condition, detail) => {
		checks[name] = Boolean(condition);
		if (!condition) failures.push({ check: name, detail: detail ?? null });
	};
	const reduceExercised =
		decisions.some((decision) => decision.action === "reduce_context") ||
		checkpointsMeta.length > 0 ||
		new Set(turns.map((turn) => turn.nativeSessionId ?? null)).size > 1 ||
		events.some((event) => event.type === "context_admin_checkpoint_saved" || event.type === "context_admin_handoff_validation");
	const notExercised = [];
	/** Strict transition check: required when a transition appears, otherwise recorded as not exercised (never as passed). */
	const hypothesisCheck = (name, condition, detail) => {
		if (reduceExercised) {
			check(name, condition, detail);
			return;
		}
		checks[name] = "not_exercised";
		notExercised.push({ check: name, reason: "reduce_context_transition_not_exercised", observed: detail ?? null });
	};

	check("mission_completed", result.status === "completed", {
		status: result.status ?? null,
		reasons: result.reasons ?? [],
	});
	check("verification_passed", result.verification?.passed === true, {
		verificationPassed: result.verification?.passed ?? null,
		reasons: result.verification?.reasons ?? [],
	});
	check("pellizco_independent_pass", result.pellizco?.status === "independent_verdict_pass", {
		pellizcoStatus: result.pellizco?.status ?? null,
	});
	check(
		"authorization_binding",
		(!expectedOperator || result.authorization?.operatorId === expectedOperator) &&
			(!expectedAuthRef || result.authorization?.authorizationReference === expectedAuthRef) &&
			(!expectedRunId || result.authorization?.runId === expectedRunId) &&
			result.authorization?.accepted === true,
		{ authorization: result.authorization ?? null },
	);

	const reduceIndex = decisions.findIndex((decision) => decision.action === "reduce_context");
	const reduceDecision = reduceIndex >= 0 ? decisions[reduceIndex] : null;
	hypothesisCheck(
		"decision_sequence_continue_then_reduce",
		decisions.length >= 2 && decisions[0]?.action === "continue_session" && reduceIndex > 0,
		{ actions: decisions.map((decision) => decision.action) },
	);
	hypothesisCheck(
		"economic_decision_inadmissible_and_reduced_admissible",
		reduceDecision?.technical?.technicalVersusEconomic === "technically_available_economically_inadmissible" &&
			reduceDecision?.economic?.admissible === false &&
			reduceDecision?.reducedContext?.accepted === true &&
			reduceDecision?.reducedContext?.admission?.admissible === true,
		{
			technicalVersusEconomic: reduceDecision?.technical?.technicalVersusEconomic ?? null,
			economicAdmissible: reduceDecision?.economic?.admissible ?? null,
			reducedAccepted: reduceDecision?.reducedContext?.accepted ?? null,
			reducedAdmissible: reduceDecision?.reducedContext?.admission?.admissible ?? null,
		},
	);
	const boundaryFormula = reduceDecision?.economic?.request7Formula ?? null;
	const boundaryFormulaRecomputed = boundaryFormula
		? boundaryFormula.maxNewTokens -
			boundaryFormula.settledNewTokens -
			boundaryFormula.reservedNewTokens -
			boundaryFormula.inputCeilingTokens -
			boundaryFormula.safetyMarginTokens
		: null;
	hypothesisCheck(
		"boundary_admission_formula_reproducible",
		Boolean(boundaryFormula) &&
			boundaryFormulaRecomputed === boundaryFormula.result &&
			reduceDecision?.economic?.admissibleOutputNew === boundaryFormula.result &&
			reduceDecision?.economic?.minimumOutputTokens === 512 &&
			boundaryFormula.maxNewTokens === 15000 &&
			boundaryFormula.safetyMarginTokens === 128,
		{ fields: boundaryFormula, recomputed: boundaryFormulaRecomputed },
	);

	const turn1Reqs = turns[0]?.requestTelemetry ?? [];
	const turn2Reqs = turns[1]?.requestTelemetry ?? [];
	const turn1ToolEvents = events.filter((event) => event.type === "tool_event" && event.data?.turn === 1);
	const turn2ToolEvents = events.filter((event) => event.type === "tool_event" && event.data?.turn === 2);
	const allTurn1Admitted = turn1Reqs.length >= 2 && turn1Reqs.every((record) => record.admission?.decision === "admitted");
	const turn1Write = turn1ToolEvents.find(
		(event) => event.data?.toolName === "write" && event.data?.path === "continuity-output.txt" && event.data?.isError === false,
	);
	const turn1Read = turn1ToolEvents.find((event) => event.data?.toolName === "read");
	check(
		"turn1_sequence_admitted_without_prewrite_read",
		allTurn1Admitted && Boolean(turn1Write) && !turn1Read,
		{
			requestCount: turn1Reqs.length,
			requests: turn1Reqs.map((record) => ({
				ordinal: record.requestOrdinal,
				bodyBytes: record.admission?.bodyBytes ?? null,
				decision: record.admission?.decision ?? null,
				reason: record.admission?.reason ?? null,
			})),
			toolEvents: turn1ToolEvents.map((event) => event.data),
		},
	);
	const allTurn2Admitted = turn2Reqs.length >= 2 && turn2Reqs.every((record) => record.admission?.decision === "admitted");
	const turn2Edit = turn2ToolEvents.find(
		(event) => event.data?.toolName === "edit" && event.data?.path === "continuity-output.txt" && event.data?.isError === false,
	);
	const turn2Write = turn2ToolEvents.find(
		(event) => event.data?.toolName === "write" && event.data?.path === "continuity-output.txt",
	);
	const finalOutputPath = path.join(workspaceDir, "continuity-output.txt");
	const finalOutput = fs.existsSync(finalOutputPath) ? fs.readFileSync(finalOutputPath, "utf8") : "";
	const finalNormalized = finalOutput.replace(/\r\n/g, "\n").replace(/\n+$/, "");
	const finalLines = finalNormalized ? finalNormalized.split("\n") : [];
	const finalProtocolExact = JSON.stringify(finalLines) === JSON.stringify(expectedLines);
	check(
		"turn2_edit_sequence_and_post_tool_response_admitted",
		allTurn2Admitted && Boolean(turn2Edit) && !turn2Write && finalProtocolExact,
		{
			requestCount: turn2Reqs.length,
			requests: turn2Reqs.map((record) => ({
				ordinal: record.requestOrdinal,
				bodyBytes: record.admission?.bodyBytes ?? null,
				decision: record.admission?.decision ?? null,
				reason: record.admission?.reason ?? null,
			})),
			toolEvents: turn2ToolEvents.map((event) => event.data),
			finalLines,
		},
	);

	const firstTurn2Request = turn2Reqs[0] ?? null;
	const lastTurn1Request = turn1Reqs.at(-1) ?? null;
	const estimateVsActual = {
		turn1Initial: {
			decisionEstimatedInputCeilingTokens: decisions[0]?.technical?.inputCeilingTokens ?? null,
			actualFirstRequestInputCeilingTokens: turn1Reqs[0]?.admission?.inputAdmission?.ceiling ?? null,
			actualFirstRequestBodyBytes: turn1Reqs[0]?.admission?.bodyBytes ?? null,
		},
		boundaryContinueAlternative: {
			decisionEstimatedInputCeilingTokens: reduceDecision?.technical?.inputCeilingTokens ?? null,
			lastTurn1ActualBodyBytes: lastTurn1Request?.admission?.bodyBytes ?? null,
			admissibleOutputNew: reduceDecision?.economic?.admissibleOutputNew ?? null,
		},
		boundaryReducedCandidate: {
			decisionEstimatedInputCeilingTokens: reduceDecision?.reducedContext?.admission?.inputCeilingTokens ?? null,
			actualFirstTurn2RequestInputCeilingTokens: firstTurn2Request?.admission?.inputAdmission?.ceiling ?? null,
			actualFirstTurn2RequestBodyBytes: firstTurn2Request?.admission?.bodyBytes ?? null,
			actualBrokerDecision: firstTurn2Request?.admission?.decision ?? null,
			handoffCostBytes:
				typeof reduceDecision?.reducedContext?.admission?.inputCeilingTokens === "number"
					? reduceDecision.reducedContext.admission.inputCeilingTokens - 64 - (turn2StartedEvent?.data?.promptBytes ?? 0)
					: null,
		},
		postToolResponses: {
			turn1PostWriteResponse: turn1Reqs.at(-1)?.admission?.decision ?? null,
			turn2PostEditResponse: turn2Reqs.at(-1)?.admission?.decision ?? null,
		},
	};
	check(
		"controller_estimate_compared_with_serialized_body",
		estimateVsActual.turn1Initial.actualFirstRequestBodyBytes !== null &&
			estimateVsActual.boundaryReducedCandidate.actualFirstTurn2RequestBodyBytes !== null &&
			estimateVsActual.boundaryReducedCandidate.actualBrokerDecision === "admitted" &&
			estimateVsActual.postToolResponses.turn1PostWriteResponse === "admitted" &&
			estimateVsActual.postToolResponses.turn2PostEditResponse === "admitted",
		estimateVsActual,
	);
	// Real cache usage (observed_positive) is evidence, not a violation; cache=0 is not required.
	// What must never happen is a *future* cache discount in admission: each admitted ceiling
	// must be exactly body bytes plus template overhead, with no verified-bound claim.
	const cacheRequests = [...turn1Reqs, ...turn2Reqs];
	check(
		"cache_evidence_observed_without_future_cache_discount",
		cacheRequests.length > 0 &&
			cacheRequests.every((record) => {
				const cached = record.usage?.cacheEvidence?.cached;
				const admission = record.admission?.inputAdmission;
				return (
					(cached === "observed_zero" || cached === "observed_positive") &&
					admission?.known === true &&
					admission?.verifiedUpperBound === false &&
					admission?.ceiling === (record.admission?.bodyBytes ?? NaN) + (admission?.templateOverheadTokens ?? NaN)
				);
			}),
		{
			cacheEvidence: cacheRequests.map((record) => record.usage?.cacheEvidence ?? null),
			admissionCeilings: cacheRequests.map((record) => ({
				bodyBytes: record.admission?.bodyBytes ?? null,
				ceiling: record.admission?.inputAdmission?.ceiling ?? null,
				verifiedUpperBound: record.admission?.inputAdmission?.verifiedUpperBound ?? null,
			})),
			policy: "no_future_cache_discount_no_bytes_per_4_guarantee",
		},
	);

	const turn1Criterion = (turns[0]?.partialCriteria ?? []).find((c) => c.criterionId === "continuity-unit-1-part-a");
	const turn2Criterion = (turns[1]?.partialCriteria ?? []).find((c) => c.criterionId === "continuity-unit-2-final");
	check(
		"partial_progress_behaviorally_verified_before_pressure",
		turn1Criterion?.passed === true &&
			turn1Criterion?.note === "partial_unit_criterion_not_final_acceptance" &&
			(turn1Criterion?.checks ?? []).some(
				(entry) =>
					entry.path === "continuity-output.txt" &&
					entry.exists === true &&
					entry.containsText === true &&
					typeof entry.bytes === "number" &&
					entry.bytes >= 100,
			) &&
			turn2Criterion?.passed === true &&
			turn2Criterion?.note === "partial_unit_criterion_not_final_acceptance",
		{ turn1Criterion: turn1Criterion ?? null, turn2Criterion: turn2Criterion ?? null },
	);
	hypothesisCheck(
		"fresh_session_transition_observed",
		turns.length === 2 &&
			typeof turns[0]?.nativeSessionId === "string" &&
			turns[0].nativeSessionId.length > 0 &&
			typeof turns[1]?.nativeSessionId === "string" &&
			turns[1].nativeSessionId.length > 0 &&
			turns[0].nativeSessionId !== turns[1].nativeSessionId,
		{ sessions: turns.map((turn) => turn.nativeSessionId ?? null) },
	);

	const cpMeta = checkpointsMeta[0] ?? null;
	let checkpointDoc = null;
	if (cpMeta?.file && fs.existsSync(cpMeta.file)) {
		checkpointDoc = JSON.parse(fs.readFileSync(cpMeta.file, "utf8"));
	}
	const checkpointPartAState = (checkpointDoc?.fileStates ?? []).find((entry) => entry.path === "continuity-output.txt") ?? null;
	const partAText = `${expectedLines[0]}\n${expectedLines[1]}`;
	const allowedPartAHash = new Set([
		sha256(partAText),
		sha256(`${partAText}\n`),
		sha256(partAText.replaceAll("\n", "\r\n")),
		sha256(`${partAText.replaceAll("\n", "\r\n")}\r\n`),
	]);
	const handoffEvent = events.find((event) => event.type === "context_admin_handoff_validation");
	const checkpointEventIndex = events.findIndex((event) => event.type === "context_admin_checkpoint_saved");
	const firstTurn2ToolIndex = events.findIndex((event) => event.type === "tool_event" && event.data?.turn === 2);
	hypothesisCheck(
		"checkpoint_preserved_provenance_hashes_and_mandatory_instructions",
		checkpointsMeta.length >= 1 &&
			cpMeta?.controllerOwnedWrite === true &&
			cpMeta?.memorySource === "local_checkpoint" &&
			typeof cpMeta?.limitation === "string" &&
			cpMeta.limitation.includes("Engram") &&
			cpMeta?.mandatoryInstructionsRetained === true &&
			cpMeta?.handoffCoverageComplete === true &&
			cpMeta?.mandatoryInstructionsRetainedInHandoff === true &&
			/^[0-9a-f]{64}$/i.test(String(cpMeta?.artifactSha256 ?? "")) &&
			/^[0-9a-f]{64}$/i.test(String(cpMeta?.handoffArtifactSha256 ?? "")) &&
			checkpointDoc?.missionId === result.missionId &&
			checkpointDoc?.memoryProvenance?.controllerOwnedWrite === true &&
			checkpointDoc?.memoryProvenance?.scope === "mission" &&
			checkpointDoc?.memoryProvenance?.source === "local_checkpoint" &&
			checkpointDoc?.memoryProvenance?.available === false &&
			Array.isArray(checkpointDoc?.mandatoryInstructions) &&
			checkpointDoc.mandatoryInstructions.length === 4 &&
			checkpointDoc.mandatoryInstructions.every((instruction) =>
				String(checkpointDoc.renderedContext ?? "").includes(String(instruction)),
			) &&
			Boolean(checkpointPartAState?.sha256) &&
			allowedPartAHash.has(String(checkpointPartAState.sha256).toLowerCase()) &&
			Boolean(handoffEvent) &&
			handoffEvent.data?.sessionContinuityOutcome === "forced_fresh_session_context_admin" &&
			checkpointEventIndex >= 0 &&
			firstTurn2ToolIndex > checkpointEventIndex,
		{
			checkpointId: checkpointDoc?.checkpointId ?? cpMeta?.checkpointId ?? null,
			fileStateSha256: checkpointPartAState?.sha256 ?? null,
			artifactSha256: cpMeta?.artifactSha256 ?? null,
			handoffArtifactSha256: cpMeta?.handoffArtifactSha256 ?? null,
			mandatoryInstructions: checkpointDoc?.mandatoryInstructions ?? [],
			sessionContinuityOutcome: handoffEvent?.data?.sessionContinuityOutcome ?? null,
		},
	);

	if (!reduceExercised) {
		// Valid alternative trajectory: the controller kept the existing session because
		// continuing was economically admissible. Prove that, never assume it.
		const alternateDecisions = decisions.filter((decision) => decision.action !== undefined);
		check(
			"alternate_continue_session_admissible_and_formula_reproducible",
			alternateDecisions.length >= 1 &&
				alternateDecisions.every((decision) => {
					const formula = decision.economic?.request7Formula ?? null;
					const recomputed = formula
						? formula.maxNewTokens -
							formula.settledNewTokens -
							formula.reservedNewTokens -
							formula.inputCeilingTokens -
							formula.safetyMarginTokens
						: null;
					return (
						decision.action === "continue_session" &&
						decision.technical?.technicalVersusEconomic === "technically_available_economically_admissible" &&
						decision.economic?.admissible === true &&
						formula !== null &&
						recomputed === formula.result &&
						decision.economic?.admissibleOutputNew === formula.result &&
						formula.result >= (decision.economic?.minimumOutputTokens ?? Infinity)
					);
				}),
			{ decisions: alternateDecisions.map((decision) => ({ action: decision.action, economic: decision.economic ?? null })) },
		);
		const turn2Controller = events.find((event) => event.type === "controller_decision" && event.data?.turn === 2);
		const turn2Session = events.find((event) => event.type === "session" && event.data?.turn === 2);
		check(
			"alternate_existing_session_continuity_observed",
			turns.length === 2 &&
				typeof turns[0]?.nativeSessionId === "string" &&
				turns[0].nativeSessionId.length > 0 &&
				turns[0].nativeSessionId === turns[1]?.nativeSessionId &&
				turn2Controller?.data?.mechanism === "existing_session" &&
				turn2Session?.data?.event === "resumed",
			{ sessions: turns.map((turn) => turn.nativeSessionId ?? null), mechanism: turn2Controller?.data?.mechanism ?? null, sessionEvent: turn2Session?.data?.event ?? null },
		);
	}

	const usage = result.ledger?.usage ?? {};
	check(
		"usage_within_original_budget",
		(result.ledger?.capViolations ?? []).length === 0 &&
			usage.turnsStarted <= 2 &&
			usage.generativeProcesses <= 2 &&
			usage.grossTokens <= 50000 &&
			usage.newTokens <= 15000 &&
			usage.wallClockMs <= 240000 &&
			usage.nativeActivityEvents <= 40 &&
			(usage.additionalUsd ?? 0) <= 0,
		{ usage, capViolations: result.ledger?.capViolations ?? [], limits: { maxTurns: 2, maxGenerativeProcesses: 2, maxGrossTokens: 50000, maxNewTokens: 15000, maxWallClockMs: 240000, maxNativeActivityEvents: 40, maxAdditionalUsd: 0 } },
	);
	check(
		"no_fallback_no_auto_apply_no_auto_merge",
		result.broker?.upstreamMode === "real_provider" &&
			(result.broker?.realProviderCalls ?? 0) > 0 &&
			result.isolation?.hostFallbackUsed === false &&
			result.isolation?.realCredentialsInWorker === false &&
			result.isolation?.leftoversFound === false &&
			result.cleanup?.effective === true &&
			result.cleanup?.leftoversFound === false &&
			(turns.reduce((sum, turn) => sum + (turn.requestTelemetry?.length ?? 0), 0) > 0) &&
			(result.containers ?? []).every((container) => container.containerRemoved === true),
		{
			broker: { upstreamMode: result.broker?.upstreamMode ?? null, realProviderCalls: result.broker?.realProviderCalls ?? 0 },
			isolation: result.isolation ?? null,
			cleanup: result.cleanup ?? null,
		},
	);
	check(
		"causal_terminal_satisfied",
		result.causalRecoveryLedger?.terminalConditions?.at(-1)?.immediateCause?.kind === "criteria_satisfied",
		{ terminal: result.causalRecoveryLedger?.terminalConditions?.at(-1) ?? null },
	);

	const status =
		failures.length > 0
			? "POST_RUN_EVIDENCE_FAIL"
			: notExercised.length > 0
				? "POST_RUN_EVIDENCE_PASS_HYPOTHESIS_NOT_EXERCISED"
				: "POST_RUN_EVIDENCE_PASS";
	const allTrue = (names) => names.every((name) => checks[name] === true);
	const outcomes = {
		functionalSuccess: allTrue([
			"mission_completed",
			"verification_passed",
			"pellizco_independent_pass",
			"turn1_sequence_admitted_without_prewrite_read",
			"turn2_edit_sequence_and_post_tool_response_admitted",
			"partial_progress_behaviorally_verified_before_pressure",
			"causal_terminal_satisfied",
		]),
		constraintsSatisfied: allTrue([
			"authorization_binding",
			"usage_within_original_budget",
			"no_fallback_no_auto_apply_no_auto_merge",
			"cache_evidence_observed_without_future_cache_discount",
		]),
		reduceContextTransition: reduceExercised ? (failures.length === 0 ? "exercised_and_verified" : "exercised_with_failures") : "not_exercised",
		existingSessionContinuity: checks.alternate_existing_session_continuity_observed === true ? "observed" : reduceExercised ? "not_applicable" : "not_observed",
	};
	const summary = {
		schemaVersion: 1,
		generatedAt: new Date().toISOString(),
		status,
		outcomes,
		notExercised,
		pressureClassification: "experimentally_induced_by_unit1_assignment_context_retained_to_boundary_not_natural_consumption",
		checks,
		failures,
		scenario: {
			runId: expectedRunId || result.authorization?.runId || null,
			authorizationReference: expectedAuthRef || result.authorization?.authorizationReference || null,
			missionId: result.missionId,
			status: result.status,
			turns: turns.length,
			sessions: turns.map((turn) => turn.nativeSessionId ?? null),
			decisions: decisions.map((decision) => ({
				action: decision.action,
				technicalVersusEconomic: decision.technical?.technicalVersusEconomic ?? null,
				admissible: decision.economic?.admissible ?? null,
				admissibleOutputNew: decision.economic?.admissibleOutputNew ?? null,
				request7Formula: decision.economic?.request7Formula ?? null,
				reducedAccepted: decision.reducedContext?.accepted ?? null,
				reducedAdmission: decision.reducedContext?.admission ?? null,
			})),
			requestSequenceByTurn: turns.map((turn) => ({
				turnNumber: turn.turnNumber,
				requests: (turn.requestTelemetry ?? []).map((record) => ({
					requestOrdinal: record.requestOrdinal,
					bodyBytes: record.admission?.bodyBytes ?? null,
					inputCeilingTokens: record.admission?.inputAdmission?.ceiling ?? null,
					decision: record.admission?.decision ?? null,
					reason: record.admission?.reason ?? null,
					usage: record.usage ?? null,
					termination: record.termination ?? null,
				})),
				toolEvents: events.filter((event) => event.type === "tool_event" && event.data?.turn === turn.turnNumber).map((event) => event.data),
				partialCriteria: turn.partialCriteria ?? [],
			})),
			estimateVsActual,
			boundaryFormula: { fields: boundaryFormula, recomputed: boundaryFormulaRecomputed },
			checkpoints: checkpointsMeta,
			partialProgress: { turn1Criterion: turn1Criterion ?? null, turn2Criterion: turn2Criterion ?? null },
			continuation: {
				turn2EditObserved: Boolean(turn2Edit),
				turn2WriteObserved: Boolean(turn2Write),
				finalLines,
			},
			verificationPassed: result.verification?.passed ?? false,
			pellizcoStatus: result.pellizco?.status ?? null,
			budget: { usage, capViolations: result.ledger?.capViolations ?? [], limits: { maxTurns: 2, maxGenerativeProcesses: 2, maxGrossTokens: 50000, maxNewTokens: 15000, maxWallClockMs: 240000, maxNativeActivityEvents: 40, maxAdditionalUsd: 0 } },
			isolation: result.isolation ?? null,
			cleanup: result.cleanup ?? null,
			broker: { upstreamMode: result.broker?.upstreamMode ?? null, realProviderCalls: result.broker?.realProviderCalls ?? 0 },
			reasoningProfile: turns[0]?.reasoningProfile ?? result.containers?.[0]?.reasoningProfile ?? null,
			causalTerminal: result.causalRecoveryLedger?.terminalConditions?.at(-1) ?? null,
			causalErrors: (result.causalRecoveryLedger?.errors ?? []).map((error) => ({ errorId: error.errorId, kind: error.kind, status: error.status })),
		},
		paths: { resultPath, missionDir, workspaceDir, journalPath, outputPath },
	};
	writeSummary(summary);
	console.log(JSON.stringify(summary, null, 2));
	process.exit(status === "POST_RUN_EVIDENCE_PASS" ? 0 : status === "POST_RUN_EVIDENCE_FAIL" ? 1 : 2);
} catch (err) {
	const summary = {
		schemaVersion: 1,
		generatedAt: new Date().toISOString(),
		status: "POST_RUN_EVIDENCE_FAIL",
		checks: { evidence_extraction: false },
		failures: [{ check: "evidence_extraction", detail: err instanceof Error ? err.message : String(err) }],
		error: err instanceof Error ? err.stack ?? err.message : String(err),
		paths: { resultPath, missionDir, workspaceDir, outputPath },
	};
	try {
		writeSummary(summary);
	} catch {
		// best effort
	}
	console.log(JSON.stringify(summary, null, 2));
	process.exit(1);
}
