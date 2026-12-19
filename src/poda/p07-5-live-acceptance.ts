/**
 * PODA v0.1 — B6 meaningful acceptance for the minimal LIVE test.
 *
 * Non-empty output is not enough: the synthetic nonce must be read and written
 * through native tools, provider usage/identity must be honestly observed, the
 * quota/billing cycle must be complete, verification must pass and cleanup must
 * be effective. Missing provider identity stays unknown; it is never replaced
 * with the expected identity.
 */
import type { PodaLiveBillingCycleEvidence } from "./p07-5-live-billing.js";
import type { PodaTwoPhaseVerificationEvidence } from "./p07-5-two-phase-verifier.js";

export type PodaCleanupResourceState =
	| "not_created"
	| "created_and_removed"
	| "created_not_removed"
	| "unknown";

export interface PodaLiveCleanupClassification {
	readonly broker: PodaCleanupResourceState;
	readonly worker: PodaCleanupResourceState;
	readonly leftoversFound: boolean;
	readonly effective: boolean;
}

/**
 * Classifies cleanup without treating "never created" as a cleanup failure,
 * while keeping effective failures and unknown states fail-closed.
 */
export function classifyPodaLiveCleanup(params: {
	readonly brokerStarted: boolean;
	readonly brokerCleanup: {
		readonly containerRemoved: boolean;
		readonly networkRemoved?: boolean;
		readonly leftoversFound: boolean;
	} | null;
	readonly workerContainers: readonly {
		readonly containerRemoved: boolean;
		readonly dockerTopAfterStopFailed: boolean;
	}[];
	readonly turnsDispatched: number;
	readonly isolationLeftoversFound: boolean;
}): PodaLiveCleanupClassification {
	const broker: PodaCleanupResourceState = params.brokerCleanup
		? params.brokerCleanup.containerRemoved &&
			params.brokerCleanup.networkRemoved === true &&
			params.brokerCleanup.leftoversFound === false
			? "created_and_removed"
			: "created_not_removed"
		: params.brokerStarted
			? "unknown"
			: "not_created";
	const worker: PodaCleanupResourceState =
		params.workerContainers.length === 0
			? params.turnsDispatched === 0
				? "not_created"
				: "unknown"
			: params.workerContainers.some((container) => !container.containerRemoved)
				? "created_not_removed"
				: params.workerContainers.every((container) => container.dockerTopAfterStopFailed)
					? "created_and_removed"
					: "unknown";
	const leftoversFound =
		params.isolationLeftoversFound ||
		params.brokerCleanup?.leftoversFound === true ||
		params.workerContainers.some((container) => !container.containerRemoved);
	const effective =
		!leftoversFound &&
		(broker === "not_created" || broker === "created_and_removed") &&
		(worker === "not_created" || worker === "created_and_removed");
	return { broker, worker, leftoversFound, effective };
}

export interface PodaMinimalLiveAcceptanceInput {
	readonly status: string;
	readonly turns: readonly {
		readonly ok: boolean;
		readonly summary: string;
		readonly observedGrossTokens: number | null;
	}[];
	readonly verification: PodaTwoPhaseVerificationEvidence | null;
	readonly broker: {
		readonly realProviderCalls: number;
		readonly requests: readonly Record<string, unknown>[];
		readonly cleanup: { readonly containerRemoved: boolean; readonly leftoversFound: boolean } | null;
	};
	readonly containers: readonly {
		readonly containerRemoved: boolean;
		readonly dockerTopAfterStopFailed: boolean;
	}[];
	readonly memory: { readonly journalEvidence: readonly string[] };
	readonly isolation: { readonly leftoversFound: boolean };
	readonly cleanup: PodaLiveCleanupClassification;
	readonly billing?: PodaLiveBillingCycleEvidence | null;
}

export interface PodaMinimalLiveAcceptanceVerdict {
	readonly schemaVersion: 1;
	readonly passed: boolean;
	readonly checks: Record<string, boolean>;
	readonly identityStatus: "observed" | "unavailable" | "mismatch";
	readonly reasons: string[];
}

export function evaluatePodaMinimalLiveAcceptance(params: {
	readonly result: PodaMinimalLiveAcceptanceInput;
	readonly nonce: string;
	readonly expectedProvider: string;
	readonly expectedModel: string;
	readonly requireBilling: boolean;
}): PodaMinimalLiveAcceptanceVerdict {
	const reasons: string[] = [];
	const checks: Record<string, boolean> = {};
	const r = params.result;
	checks.completed = r.status === "completed";
	if (!checks.completed) reasons.push("mission did not complete");
	checks.one_turn = r.turns.length === 1 && r.turns[0]?.ok === true;
	if (!checks.one_turn) reasons.push("expected exactly one successful generative turn");
	const journal = r.memory.journalEvidence;
	checks.read_input_native_tool = journal.some((entry) => entry.startsWith("read:input.txt:ok"));
	checks.write_output_native_tool = journal.some(
		(entry) => entry.startsWith("write:live-minimal-output.txt:ok"),
	);
	checks.native_tools_used = checks.read_input_native_tool && checks.write_output_native_tool;
	if (!checks.native_tools_used) {
		reasons.push("native read(input.txt) and write(live-minimal-output.txt) tool evidence missing");
	}

	checks.verification_passed = r.verification?.passed === true;
	if (!checks.verification_passed) reasons.push("independent verification did not pass");
	const manifest = r.verification?.workspaceManifest ?? {};
	const verdictChecks = (r.verification?.evaluatorPhase?.verdict?.checks ?? {}) as Record<string, unknown>;
	checks.protected_nonce_criterion_checked =
		typeof params.nonce === "string" &&
		params.nonce.length >= 8 &&
		verdictChecks.requiredFileContainsText === true &&
		r.verification?.evaluatorPhase?.verdict?.executedCandidateCode === false &&
		r.verification?.evaluatorPhase?.verdict?.candidateStdoutUsedForVerdict === false;
	if (!checks.protected_nonce_criterion_checked) {
		reasons.push("protected nonce criterion was not checked independently");
	}
	checks.output_contains_nonce = Boolean(
		manifest["live-minimal-output.txt"]?.sha256 &&
			r.verification?.changedFiles.includes("live-minimal-output.txt"),
	);
	if (!checks.output_contains_nonce) reasons.push("authorized output file not observed in verification manifest");
	const cleanedSummary = (r.turns[0]?.summary ?? "")
		.replace(/^\[(?:simulated model responses through PODA broker|CommandCode via PODA broker)\]\s*/, "")
		.trim();
	checks.response_generative_observed =
		r.turns[0]?.ok === true &&
		cleanedSummary.length > 0 &&
		!/^Pi exited\b/.test(cleanedSummary);
	if (!checks.response_generative_observed) reasons.push("no generative response observed");

	const completed = r.broker.requests.filter((record) => record.status === "completed");
	const withUsage = completed.filter((record) => {
		const usage = record.usage as { observed?: boolean; input?: number | null; output?: number | null; cached?: number | null } | undefined;
		return (
			usage?.observed === true &&
			typeof usage.input === "number" &&
			typeof usage.output === "number" &&
			typeof usage.cached === "number"
		);
	});
	checks.provider_usage_observed =
		withUsage.length > 0 &&
		withUsage.some((record) => {
			const usage = record.usage as { output?: number };
			return (usage.output ?? 0) > 0;
		});
	if (!checks.provider_usage_observed) reasons.push("provider usage (input/cached/output) was not observed");
	const attempted = r.broker.requests.filter(
		(record) => record.providerAttempted === true || Number(record.providerAttempts) > 0,
	);
	checks.provider_attempt_recorded = attempted.length > 0;
	checks.provider_request_sent = r.broker.requests.some((record) => record.requestSent === true);
	checks.provider_response_received = r.broker.requests.some(
		(record) => record.responseHeadersReceived === true,
	);
	checks.real_provider_call_observed =
		r.broker.realProviderCalls > 0 &&
		completed.some(
			(record) =>
				Number(record.realProviderCalls) > 0 &&
				record.requestSent === true &&
				record.responseHeadersReceived === true,
		);
	if (!checks.provider_attempt_recorded) reasons.push("no provider transport attempt was recorded");
	if (!checks.provider_request_sent) reasons.push("no provider HTTP request was observed as sent");
	if (!checks.provider_response_received) reasons.push("no provider response headers were observed");
	if (!checks.real_provider_call_observed) {
		reasons.push("no completed provider response with a sent request and observed usage was recorded");
	}
	checks.streaming_observed = completed.some((record) => Number(record.chunksSent) > 0);
	if (!checks.streaming_observed) reasons.push("streaming chunks were not observed");

	let identityStatus: PodaMinimalLiveAcceptanceVerdict["identityStatus"] = "unavailable";
	let identityMismatch = false;
	for (const record of completed) {
		const observed = record.observedIdentity as { provider?: string | null; model?: string | null } | undefined;
		if (!observed) continue;
		if (observed.provider !== null && observed.provider !== undefined) {
			if (observed.provider !== params.expectedProvider) identityMismatch = true;
			else identityStatus = "observed";
		}
		if (observed.model !== null && observed.model !== undefined) {
			if (observed.model !== params.expectedModel) identityMismatch = true;
			else identityStatus = "observed";
		}
	}
	if (identityMismatch) {
		identityStatus = "mismatch";
		reasons.push("observed provider identity differs from the authorized identity");
	}
	checks.identity_not_substituted = identityStatus !== "mismatch";
	if (!checks.identity_not_substituted) reasons.push("missing identity must remain unknown, not substituted");

	if (params.requireBilling) {
		const billing = r.billing;
		checks.billing_cycle_ok =
			Boolean(billing) &&
			billing!.ok === true &&
			billing!.turns.length >= 1 &&
			billing!.final !== null &&
			billing!.final!.ok === true &&
			billing!.baseline.purchasedCredits === 0 &&
			billing!.baseline.belowThreshold === false &&
			billing!.baseline.monthlyCredits !== null &&
			billing!.baseline.monthlyCredits >= 5 &&
			billing!.final!.purchasedCredits === 0 &&
			billing!.final!.belowThreshold === false;
		if (!checks.billing_cycle_ok) reasons.push("quota/billing baseline-before-after cycle incomplete or unsafe");
	} else {
		checks.billing_cycle_ok = true;
	}

	const cleanup = r.cleanup;
	checks.cleanup_broker_resource =
		cleanup.broker === "not_created" || cleanup.broker === "created_and_removed";
	checks.cleanup_worker_resource =
		cleanup.worker === "not_created" || cleanup.worker === "created_and_removed";
	checks.cleanup_no_leftovers =
		cleanup.leftoversFound === false && r.isolation.leftoversFound === false;
	checks.cleanup =
		cleanup.effective === true &&
		checks.cleanup_broker_resource &&
		checks.cleanup_worker_resource &&
		checks.cleanup_no_leftovers;
	if (!checks.cleanup) {
		reasons.push(
			`container/broker cleanup was not effective (broker=${cleanup.broker}, worker=${cleanup.worker}, leftovers=${String(cleanup.leftoversFound || r.isolation.leftoversFound)})`,
		);
	}

	return {
		schemaVersion: 1,
		passed: reasons.length === 0,
		checks,
		identityStatus,
		reasons: [...new Set(reasons)],
	};
}
