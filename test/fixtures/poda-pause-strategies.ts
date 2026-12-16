/**
 * Offline comparison of what the controller can do about a preventive pause.
 * It uses the real decision functions with a scripted agent, so it can prove
 * what the controller allows or stops. It cannot prove what a model will do.
 */
import { decidePodaPauseRecovery } from "../../src/poda/p07-5-preventive-pause.js";
import {
	derivePodaUnitWatermark,
	evaluatePodaPauseStrategy,
	PODA_READ_CALL_BYTES,
	PODA_REQUEST_BASE_BYTES,
	podaAuthorizedMaxBodyBytes,
} from "../../src/poda/p07-5-working-context.js";

const MARGIN_TOKENS = 192;
const BYTES_PER_TOKEN = 4;
const MAX_OUTPUT_TOKENS = 8192;

export interface PauseScenario {
	readonly promptBytes: number;
	/** Extra prompt of a session that follows a pause: checkpoint, note and feedback. */
	readonly handoffBytes: number;
	/** Batches of reads the agent makes when nobody gives it the content. */
	readonly readBatches: readonly (readonly { readonly id: string; readonly bytes: number }[])[];
	/** What the unit really needs. */
	readonly needed: readonly { readonly id: string; readonly bytes: number }[];
	readonly writeBytes: number;
	/** The agent reads everything again although it already has the content. */
	readonly ignoresRecoveredContext?: boolean;
	/** The agent never writes, or its edits never change the file. */
	readonly neverWrites?: boolean;
	readonly editsFail?: boolean;
	readonly newTokensAlreadySpent?: number;
}

export interface PausePolicy {
	readonly adaptiveWatermark: boolean;
	readonly selectiveRecovery: boolean;
}

export const PAUSE_POLICIES = {
	A_current: { adaptiveWatermark: false, selectiveRecovery: false },
	B_adaptive_watermark: { adaptiveWatermark: true, selectiveRecovery: false },
	C_selective_recovery: { adaptiveWatermark: false, selectiveRecovery: true },
	D_combined: { adaptiveWatermark: true, selectiveRecovery: true },
} as const satisfies Record<string, PausePolicy>;

export interface PauseOutcome {
	readonly written: boolean;
	readonly stopReason: string;
	readonly sessions: number;
	readonly pauses: number;
	readonly bodies: readonly (readonly number[])[];
	readonly newTokens: number;
	readonly largestAdmittedBody: number;
	readonly smallestAdmittedOutput: number;
	readonly repeatedReadBytes: number;
	readonly watermark: number;
	readonly maximum: number;
}

export const PAUSE_BUDGET = { maxNewTokens: 60_000, maxTurns: 4, minimumUsefulOutputTokens: 4096, baselineWatermark: 32_768 };

export function runPauseScenario(scenario: PauseScenario, policy: PausePolicy): PauseOutcome {
	const { maxNewTokens, maxTurns, minimumUsefulOutputTokens, baselineWatermark } = PAUSE_BUDGET;
	const maximum = podaAuthorizedMaxBodyBytes(maxNewTokens, minimumUsefulOutputTokens);
	const neededBytes = scenario.needed.reduce((sum, read) => sum + read.bytes + PODA_READ_CALL_BYTES, 0);
	const watermark = policy.adaptiveWatermark
		? derivePodaUnitWatermark({
				workUnitId: "unit",
				promptBytes: scenario.promptBytes,
				context: {
					excerpts: scenario.needed.map(({ id, bytes }) => ({
						path: id, firstLine: 1, lastLine: 1, totalLines: 1, bytes, fileSha256: "", excerptSha256: "", text: "x".repeat(bytes),
					})),
					unavailable: [],
				},
				minimumUsefulOutputTokens,
				baselineBytes: baselineWatermark,
				authorizedMaxBodyBytes: maximum,
			}).bodyWatermarkBytes
		: baselineWatermark;
	let newTokens = scenario.newTokensAlreadySpent ?? 0;
	const bodies: number[][] = [];
	const seen = new Set<string>();
	let repeatedReadBytes = 0;
	let pauses = 0;
	let written = false;
	let recovered = false;
	let largestAdmittedBody = 0;
	let smallestAdmittedOutput = MAX_OUTPUT_TOKENS;
	let dispatchesWithoutPause = 0;
	const finish = (stopReason: string): PauseOutcome => ({
		written, stopReason, sessions: bodies.length, pauses, bodies, newTokens, largestAdmittedBody, smallestAdmittedOutput, repeatedReadBytes, watermark, maximum,
	});

	for (let turn = 1; turn <= maxTurns; turn += 1) {
		let body = PODA_REQUEST_BASE_BYTES + scenario.promptBytes + (turn > 1 ? scenario.handoffBytes : 0) + (recovered ? neededBytes : 0);
		const session: number[] = [];
		bodies.push(session);
		const send = (outputBytes: number): "sent" | "paused" => {
			session.push(body);
			const admissible = maxNewTokens - newTokens - body - MARGIN_TOKENS;
			if (body > watermark || admissible < minimumUsefulOutputTokens) return "paused";
			largestAdmittedBody = Math.max(largestAdmittedBody, body);
			smallestAdmittedOutput = Math.min(smallestAdmittedOutput, admissible);
			newTokens += Math.ceil((body + outputBytes) / BYTES_PER_TOKEN);
			body += outputBytes;
			return "sent";
		};
		let state: "sent" | "paused" = "sent";
		const batches = recovered && !scenario.ignoresRecoveredContext ? [] : scenario.readBatches;
		for (const batch of batches) {
			state = send(0);
			if (state === "paused") break;
			for (const read of batch) {
				body += read.bytes + PODA_READ_CALL_BYTES;
				if (seen.has(read.id)) repeatedReadBytes += read.bytes;
				seen.add(read.id);
			}
		}
		if (state === "sent") state = send(scenario.neverWrites ? 0 : scenario.writeBytes);
		if (state === "sent" && !scenario.neverWrites && !scenario.editsFail) written = true;
		if (state === "sent" && !scenario.neverWrites) state = send(0);
		if (state === "sent") {
			if (written) return finish("unit_done");
			dispatchesWithoutPause += 1;
			if (dispatchesWithoutPause >= 2) return finish("no_verifiable_progress");
			continue;
		}
		pauses += 1;
		const decision = decidePodaPauseRecovery({
			limits: { maxPausesPerWorkUnit: 2, maxPausesPerMission: 4, maxFreshSessionsPerMission: 4 },
			pausesForWorkUnit: pauses,
			pausesForMission: pauses,
			consecutivePausesWithoutProgress: pauses,
			reconciliation: { brokerSettled: true, activeRequests: 0, reservedGrossTokens: 0, reservedNewTokens: 0, unresolvedToolCalls: 0 },
			workUnitSatisfied: written,
			remainingWorkUnits: 0,
			admittedRequestsInAttempt: session.length - 1,
			attemptUsedFreshSession: true,
			nextDispatchBudgetReasons: turn >= maxTurns ? ["turns"] : [],
		});
		if (decision.action === "advance_work_unit") return finish("unit_done");
		if (decision.action === "stop") return finish(decision.stopReason!);
		if (policy.selectiveRecovery) {
			const base = PODA_REQUEST_BASE_BYTES + scenario.promptBytes + scenario.handoffBytes;
			const fits = base + neededBytes <= watermark;
			const strategy = evaluatePodaPauseStrategy({
				pausedBodyBytes: body,
				watermarkBytes: watermark,
				minimumUsefulOutputTokens,
				remainingNewTokens: maxNewTokens - newTokens,
				remainingGrossTokens: 200_000,
				firstRequestBytes: base + (fits ? neededBytes : 0),
				pendingContextBytes: fits ? 0 : neededBytes,
				recoveredBytes: fits ? neededBytes : 0,
				pendingUnitBodyBytes: [],
			});
			if (!strategy.proceed) return finish("preventive_pause_same_strategy");
			recovered = fits;
		}
	}
	return finish("max_turns");
}

const read = (id: string, bytes: number) => ({ id, bytes });
const MODEL = read("observer-model.ts", 5_596);

/** Sizes of observer step 01, taken from its preserved session files and broker accounting. */
export const STEP_01: PauseScenario = {
	promptBytes: 1_448,
	handoffBytes: 5_634,
	readBatches: [
		[read("contract 55-212", 5_862), MODEL],
		[read("contract 1-60", 2_050), read("contract 212-410", 12_690)],
	],
	needed: [read("contract 31-243", 8_740), MODEL],
	// The reference implementation of the test fixtures needs less than half of this.
	writeBytes: 8_192,
};

/** Body of every request of the real run. The last one of each session was paused. */
export const STEP_01_OBSERVED_BODIES = [[6_079, 18_178, 33_453], [11_714, 23_984, 39_413]] as const;
export const STEP_01_OBSERVED_NEW_TOKENS = 12_697;
