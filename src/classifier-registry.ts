/**
 * Provider-agnostic Classifier Registry for IDU-PI and PODA.
 *
 * Architectural invariants:
 * 1. Tiers (`L0_DETERMINISTIC`, `L1_FAST_DISAMBIGUATION`, `L2_HIGH_PRECISION_ARBITRATION`)
 *    describe precision/arbitration needs, NEVER specific providers or protocols.
 *    A single eligible adapter may serve both L1 and L2; Kev, Jev, Laya, Gemini,
 *    Luna Decision, and subscription models are all optional pluggable adapters.
 * 2. Works 100% without GPU, without Kev/Jev, and without any mandatory remote provider:
 *    `L0_DETERMINISTIC` is always available. When L0 cannot resolve and no higher-tier
 *    adapter passes hard gates, the registry abstains and asks for clarification.
 * 3. Privacy is policy-based, NOT location-based: unverified `localhost` fails closed;
 *    verified remote low-cost/subscription adapters with no-training + ZDR (+ remote
 *    authorization for D2) are eligible for D1/D2.
 * 4. Classifiers ONLY recommend; deterministic code enforces all mandatory constraints
 *    and explicitly distinguishes `heuristic_score`, `calibrated_probability`, and
 *    `observed_evidence`.
 */
import { arbitrateWithJev, redactErrorDetail } from "./arbitration.js";
import {
	classifyConfidenceGrade,
	computeWilsonLowerBound95,
	DEFAULT_ADVISOR_POLICY,
	type AccountQuotaState,
	type AdvisorPolicy,
	type BillingKind,
	type ConfidenceGrade,
	type DataClass,
	type EgressKind,
	type GateViolation,
	type QuotaDelta,
	type RetentionPolicy,
	type TrainingPolicy,
} from "./routing-advisor.js";
import type { ClassificationTierRef, ScoreKind } from "./idu-do.js";

export type ClassificationTier = ClassificationTierRef;

export type ClassifierAdapterKind =
	| "deterministic_local"
	| "specialized_classifier"
	| "local_model"
	| "low_cost_api"
	| "subscription_cli"
	| "remote_api";

export type EgressVerificationKind =
	| "in_process_no_io"
	| "verified_loopback_no_upstream"
	| "declared_remote_contract"
	| "unverified";

export interface IntermediaryAttestation {
	name: string;
	training: TrainingPolicy;
	retention: RetentionPolicy;
	policyVerified: boolean;
}

export interface ClassifierPrivacyProfile {
	egress: EgressKind;
	egressVerification: EgressVerificationKind;
	training: TrainingPolicy;
	retention: RetentionPolicy;
	policyVerified: boolean;
	effectiveProvider: string | null;
	effectiveAccount: string | null;
	effectiveEndpoint: string | null;
	intermediaries: IntermediaryAttestation[];
	noFallbackToUnapproved: boolean;
	explicitRemoteAuthorization?: boolean;
	secretSafeMechanism?: boolean;
}

export interface ClassifierDescriptor {
	adapterId: string;
	label: string;
	kind: ClassifierAdapterKind;
	supportedTiers: ClassificationTier[];
	billingKind: BillingKind;
	accountKey: string | null;
	privacy: ClassifierPrivacyProfile;
	costModel: {
		startupMs: number | null;
		startupUsdEq: number | null;
		perCallMeteredUsd: number | null;
		perCallApiEquivalentUsd: number | null;
		expectedLatencyMs: number | null;
		quotaDelta: QuotaDelta;
	};
	empiricalPerformance: {
		sampleSize: number;
		verifiedCorrect: number;
		verifiedRecall: number | null;
		/** Explicitly derived via Wilson 95% lower bound, or null when sampleSize === 0. */
		wilsonLowerBound95: number | null;
		confidenceGrade: ConfidenceGrade;
	};
	/** Every non-L0 classifier is optional and eligible for subtractive ablation in PODA. */
	optional: boolean;
}

export interface ClassificationCandidate {
	id: string;
	summary: string;
	groupId?: string;
	tags?: string[];
}

export interface MinimizedClassificationInput {
	taskId: string;
	dataClass: DataClass;
	requiredTier: ClassificationTier;
	redactedIntentSummary: string;
	candidates: ClassificationCandidate[];
	hierarchical?: boolean;
	maxSelections?: number;
	confidenceFloor?: number;
}

export interface ClassificationSelection {
	id: string;
	score: number;
	scoreKind: ScoreKind;
	/** Present only when scoreKind === "observed_evidence". */
	sampleSize?: number;
	wilsonLowerBound95?: number | null;
	rationale?: string;
}

export interface ClassificationOutput {
	adapterId: string;
	tierExecuted: ClassificationTier;
	scoreKind: ScoreKind;
	status: "selected" | "ambiguous" | "abstain" | "unavailable";
	selections: ClassificationSelection[];
	/** Numeric score/probability of the top selection, interpreted strictly via `scoreKind`. */
	topScore: number | null;
	latencyMs: number;
	meteredCostUsd: number | null;
	apiEquivalentUsd: number | null;
	requiresClarification: boolean;
	warnings: string[];
}

export interface ClassifierAdapter {
	readonly descriptor: ClassifierDescriptor;
	isAvailable(): Promise<{ available: boolean; reason?: string }>;
	classify(
		input: MinimizedClassificationInput,
		signal?: AbortSignal,
	): Promise<ClassificationOutput>;
}

export interface ClassifierSelectionTrace {
	adapterId: string;
	eligible: boolean;
	violations: GateViolation[];
	score: number | null;
}

export interface RegistryClassificationResult extends ClassificationOutput {
	evaluatedAdapters: ClassifierSelectionTrace[];
	payloadMinimized: boolean;
	payloadViolations: GateViolation[];
}

const RAW_DIFF_RE = /(?:^diff --git\s|^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@)/m;
const RAW_SECRET_RE =
	/(?:\bsk-[A-Za-z0-9_-]{12,}\b|\bghp_[A-Za-z0-9]{16,}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._-]{12,}\b)/;

/**
 * Deterministic payload minimizer & scrubber run BEFORE any non-L0 classifier
 * receives input. Blocks raw full diffs, secrets, and oversized payloads.
 */
export function minimizeClassificationInput(
	raw: {
		taskId: string;
		dataClass: DataClass;
		requiredTier: ClassificationTier;
		intentText: string;
		candidates: ClassificationCandidate[];
		hierarchical?: boolean;
		maxSelections?: number;
		confidenceFloor?: number;
	},
	options?: { allowRemoteTarget?: boolean; maxIntentChars?: number },
): {
	ok: boolean;
	minimized: MinimizedClassificationInput;
	violations: GateViolation[];
} {
	const violations: GateViolation[] = [];
	const maxIntentChars = options?.maxIntentChars ?? 400;

	if (RAW_DIFF_RE.test(raw.intentText)) {
		violations.push({
			code: "PRIVACY_UNVERIFIED_POLICY",
			detail: "Full git diffs must NEVER be sent to external/semantic classifiers; provide a minimal redacted intent summary instead.",
		});
	}

	if (RAW_SECRET_RE.test(raw.intentText)) {
		violations.push({
			code: "PRIVACY_D3_FORBIDDEN",
			detail: "Secret/credential pattern detected in classifier input; blocked before dispatch.",
		});
	}

	const redactedIntentSummary = redactErrorDetail(raw.intentText, maxIntentChars);
	const sanitizedCandidates = raw.candidates.map((c) => ({
		id: c.id,
		summary: redactErrorDetail(c.summary, 180),
		...(c.groupId ? { groupId: c.groupId } : {}),
		...(c.tags ? { tags: c.tags.slice(0, 6) } : {}),
	}));

	return {
		ok: violations.length === 0,
		minimized: {
			taskId: raw.taskId,
			dataClass: raw.dataClass,
			requiredTier: raw.requiredTier,
			redactedIntentSummary,
			candidates: sanitizedCandidates,
			hierarchical: raw.hierarchical,
			maxSelections: raw.maxSelections,
			confidenceFloor: raw.confidenceFloor,
		},
		violations,
	};
}

/**
 * Deterministic hard privacy, budget, and quota gate for a classifier adapter.
 * Policy-based, NOT location-based:
 * - Unverified `localhost` fails closed (`egressVerification === "unverified"`).
 * - Verified remote low-cost/subscription classifiers pass on D1/D2 when
 *   provider, account, endpoint, and all intermediaries verify no-training + ZDR
 *   (+ explicitRemoteAuthorization on D2).
 */
export function evaluateClassifierEligibility(params: {
	descriptor: ClassifierDescriptor;
	dataClass: DataClass;
	policy: AdvisorPolicy;
	accounts: Record<string, AccountQuotaState>;
	explicitRemoteAuthorizationForD2?: boolean;
}): GateViolation[] {
	const { descriptor, dataClass, policy, accounts } = params;
	const violations: GateViolation[] = [];
	const p = descriptor.privacy;

	// 1. Privacy hard gate (runs BEFORE cost comparison).
	if (dataClass === "D3") {
		if (
			p.egress !== "local_only" ||
			!p.policyVerified ||
			p.egressVerification === "unverified" ||
			!p.secretSafeMechanism
		) {
			violations.push({
				code: "PRIVACY_D3_FORBIDDEN",
				detail: `Classifier "${descriptor.adapterId}" cannot process D3 data without verified secret-safe in-process/local isolation.`,
			});
		}
	} else if (dataClass === "D1" || dataClass === "D2") {
		// Unverified localhost or unknown egress fails closed!
		if (p.egress === "unknown" || p.egressVerification === "unverified") {
			violations.push({
				code: "PRIVACY_UNVERIFIED_POLICY",
				detail: `Classifier "${descriptor.adapterId}" has unverified effective egress ("${p.egressVerification}"); localhost does not imply privacy automatically.`,
			});
		} else if (p.egress === "local_only") {
			if (!p.policyVerified) {
				violations.push({
					code: "PRIVACY_UNVERIFIED_POLICY",
					detail: `Local classifier "${descriptor.adapterId}" lacks verified policy attestation for ${dataClass}.`,
				});
			}
		} else {
			// Remote classifier on D1/D2: permitted when effective provider/account/endpoint/intermediaries are verified.
			if (!p.policyVerified) {
				violations.push({
					code: "PRIVACY_UNVERIFIED_POLICY",
					detail: `Remote classifier "${descriptor.adapterId}" lacks verified privacy attestation for ${dataClass}.`,
				});
			}
			if (!p.effectiveProvider || !p.effectiveEndpoint) {
				violations.push({
					code: "PRIVACY_MISSING_ENDPOINT_IDENTITY",
					detail: `Remote classifier "${descriptor.adapterId}" must declare effectiveProvider and effectiveEndpoint.`,
				});
			}
			if (!p.noFallbackToUnapproved) {
				violations.push({
					code: "PRIVACY_FALLBACK_UNRESTRICTED",
					detail: `Remote classifier "${descriptor.adapterId}" allows fallback to unapproved providers.`,
				});
			}
			if (p.training !== "deny") {
				violations.push({
					code: "PRIVACY_TRAINING_NOT_DENIED",
					detail: `Remote classifier "${descriptor.adapterId}" does not guarantee training="deny" for ${dataClass}.`,
				});
			}
			if (policy.requireZdrForPrivate && p.retention !== "zero") {
				violations.push({
					code: "PRIVACY_ZDR_REQUIRED",
					detail: `Remote classifier "${descriptor.adapterId}" does not guarantee zero data retention (ZDR).`,
				});
			}
			for (const inter of p.intermediaries) {
				if (
					!inter.policyVerified ||
					inter.training !== "deny" ||
					(policy.requireZdrForPrivate && inter.retention !== "zero")
				) {
					violations.push({
						code: "PRIVACY_INTERMEDIARY_TOOL_DENIED",
						detail: `Intermediary "${inter.name}" for classifier "${descriptor.adapterId}" fails ${dataClass} privacy guarantees.`,
					});
				}
			}
			const remoteAuth = Boolean(
				p.explicitRemoteAuthorization || params.explicitRemoteAuthorizationForD2,
			);
			if (dataClass === "D2" && !remoteAuth) {
				violations.push({
					code: "PRIVACY_D2_REMOTE_UNAUTHORISED",
					detail: `Remote classifier "${descriptor.adapterId}" requires explicit remote authorization for D2 data.`,
				});
			}
		}
	}

	// 2. Monetary budget cap (unknown !== 0 for metered APIs).
	if (policy.maxMeteredSpendUsd !== null) {
		const isMeteredApi =
			descriptor.billingKind === "low_cost_api" || descriptor.billingKind === "premium_api";
		if (isMeteredApi && descriptor.costModel.perCallMeteredUsd === null) {
			violations.push({
				code: "BUDGET_UNKNOWN_METERED_COST",
				detail: `Metered classifier "${descriptor.adapterId}" has unknown per-call monetary cost.`,
			});
		} else if (
			descriptor.costModel.perCallMeteredUsd !== null &&
			descriptor.costModel.perCallMeteredUsd > policy.maxMeteredSpendUsd
		) {
			violations.push({
				code: "BUDGET_METERED_EXCEEDED",
				detail: `Classifier "${descriptor.adapterId}" per-call cost ($${descriptor.costModel.perCallMeteredUsd}) exceeds cap ($${policy.maxMeteredSpendUsd}).`,
			});
		}
	}

	// 3. Latency ceiling.
	if (
		policy.maxLatencyMs !== null &&
		descriptor.costModel.expectedLatencyMs !== null &&
		descriptor.costModel.expectedLatencyMs > policy.maxLatencyMs
	) {
		violations.push({
			code: "LATENCY_EXCEEDED",
			detail: `Classifier "${descriptor.adapterId}" latency (${descriptor.costModel.expectedLatencyMs}ms) exceeds maxLatencyMs (${policy.maxLatencyMs}ms).`,
		});
	}

	// 4. Account quota reserve check (unknown !== 0).
	if (descriptor.accountKey) {
		const acct = accounts[descriptor.accountKey];
		const delta = descriptor.costModel.quotaDelta;
		const reserve5h = acct?.reserve5hPct ?? policy.defaultReserve5hPct;
		const reserveW = acct?.reserveWeeklyPct ?? policy.defaultReserveWeeklyPct;
		if (!acct || (acct.remaining5hPct === null && acct.remainingWeeklyPct === null)) {
			if (policy.failClosedOnUnknownQuota) {
				violations.push({
					code: "QUOTA_UNKNOWN_FAIL_CLOSED",
					detail: `Account "${descriptor.accountKey}" quota is unknown for classifier "${descriptor.adapterId}".`,
				});
			}
		} else {
			if (
				acct.remaining5hPct !== null &&
				delta.window5hPp !== null &&
				acct.remaining5hPct - delta.window5hPp < reserve5h
			) {
				violations.push({
					code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
					detail: `Classifier "${descriptor.adapterId}" would breach 5h quota reserve on "${descriptor.accountKey}".`,
				});
			}
			if (
				acct.remainingWeeklyPct !== null &&
				delta.windowWeeklyPp !== null &&
				acct.remainingWeeklyPct - delta.windowWeeklyPp < reserveW
			) {
				violations.push({
					code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
					detail: `Classifier "${descriptor.adapterId}" would breach weekly quota reserve on "${descriptor.accountKey}".`,
				});
			}
		}
	}

	return violations;
}

function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter((t) => t.length >= 2);
}

/**
 * Built-in Level 0 deterministic lexical/BM25 classifier.
 * Zero GPU, zero network, zero external dependencies — always available.
 * Supports optional 2-step hierarchical grouping (inspired by jev-mcp-router, MIT)
 * and always labels its output honestly as `scoreKind: "heuristic_score"`.
 */
export class DeterministicLexicalAdapter implements ClassifierAdapter {
	public readonly descriptor: ClassifierDescriptor = {
		adapterId: "l0:deterministic-bm25",
		label: "Built-in L0 Deterministic BM25/Lexical Classifier",
		kind: "deterministic_local",
		supportedTiers: ["L0_DETERMINISTIC"],
		billingKind: "none",
		accountKey: null,
		privacy: {
			egress: "local_only",
			egressVerification: "in_process_no_io",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			effectiveProvider: "in-process",
			effectiveAccount: null,
			effectiveEndpoint: null,
			intermediaries: [],
			noFallbackToUnapproved: true,
			secretSafeMechanism: true,
		},
		costModel: {
			startupMs: 0,
			startupUsdEq: 0,
			perCallMeteredUsd: 0,
			perCallApiEquivalentUsd: 0,
			expectedLatencyMs: 2,
			quotaDelta: { window5hPp: 0, windowWeeklyPp: 0 },
		},
		empiricalPerformance: {
			sampleSize: 0,
			verifiedCorrect: 0,
			verifiedRecall: null,
			wilsonLowerBound95: null,
			confidenceGrade: "none",
		},
		optional: false,
	};

	public async isAvailable(): Promise<{ available: boolean; reason?: string }> {
		return { available: true };
	}

	public async classify(input: MinimizedClassificationInput): Promise<ClassificationOutput> {
		const start = Date.now();
		const qTerms = [...new Set(tokenize(input.redactedIntentSummary))];
		const maxSel = Math.max(1, input.maxSelections ?? 5);

		if (qTerms.length === 0 || input.candidates.length === 0) {
			return {
				adapterId: this.descriptor.adapterId,
				tierExecuted: "L0_DETERMINISTIC",
				scoreKind: "heuristic_score",
				status: "ambiguous",
				selections: [],
				topScore: null,
				latencyMs: Date.now() - start,
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				requiresClarification: true,
				warnings: ["Empty query terms or empty candidate set for L0 classification."],
			};
		}

		// Optional 2-step hierarchical pre-filter by groupId when candidate list is large.
		let pool = input.candidates;
		if (input.hierarchical && input.candidates.length > 20) {
			const groupDocs = new Map<string, string>();
			for (const c of input.candidates) {
				const gid = c.groupId ?? "default";
				groupDocs.set(gid, `${groupDocs.get(gid) ?? ""} ${c.id} ${c.summary}`);
			}
			const keptGroups = new Set<string>();
			for (const [gid, doc] of groupDocs.entries()) {
				const docSet = new Set(tokenize(doc));
				const overlap = qTerms.filter((t) => docSet.has(t)).length;
				if (overlap > 0) keptGroups.add(gid);
			}
			if (keptGroups.size > 0) {
				pool = input.candidates.filter((c) => keptGroups.has(c.groupId ?? "default"));
			}
		}

		// Compute simple BM25-like IDF-weighted scores.
		const docs = pool.map((c) => {
			const tokens = tokenize(`${c.id} ${c.groupId ?? ""} ${(c.tags ?? []).join(" ")} ${c.summary}`);
			const freq = new Map<string, number>();
			for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
			return { c, tokens, freq };
		});
		const avgLen = Math.max(1, docs.reduce((s, d) => s + d.tokens.length, 0) / Math.max(1, docs.length));
		const N = docs.length;
		const df = new Map<string, number>();
		for (const term of qTerms) {
			let count = 0;
			for (const d of docs) {
				if (d.freq.has(term)) count += 1;
			}
			df.set(term, count);
		}

		const k1 = 1.2;
		const b = 0.75;
		const rawScored = docs.map((d) => {
			let score = 0;
			for (const term of qTerms) {
				const tf = d.freq.get(term) ?? 0;
				if (tf === 0) continue;
				const docFreq = df.get(term) ?? 0;
				const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
				score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.tokens.length) / avgLen)));
			}
			// Exact ID/name boost
			const qLower = input.redactedIntentSummary.toLowerCase();
			if (qLower.includes(d.c.id.toLowerCase())) score += 2.0;
			return { c: d.c, rawScore: score };
		});

		const maxRaw = Math.max(0, ...rawScored.map((x) => x.rawScore));
		const ranked = rawScored
			.filter((x) => x.rawScore > 0)
			.sort((a, b) => b.rawScore - a.rawScore || a.c.id.localeCompare(b.c.id))
			.slice(0, maxSel)
			.map((x) => ({
				id: x.c.id,
				score: maxRaw > 0 ? Math.round((x.rawScore / (maxRaw + 1)) * 1000) / 1000 : 0,
				scoreKind: "heuristic_score" as const,
			}));

		// Ambiguity detection: no hits OR top two candidates tied closely without exact match.
		const top = ranked[0]?.score ?? null;
		const second = ranked[1]?.score ?? 0;
		const clearWinner =
			ranked.length > 0 &&
			(ranked.length === 1 || (top !== null && top - second >= 0.08));

		return {
			adapterId: this.descriptor.adapterId,
			tierExecuted: "L0_DETERMINISTIC",
			scoreKind: "heuristic_score",
			status: clearWinner ? "selected" : "ambiguous",
			selections: ranked,
			topScore: top,
			latencyMs: Date.now() - start,
			meteredCostUsd: 0,
			apiEquivalentUsd: 0,
			requiresClarification: !clearWinner,
			warnings: clearWinner
				? []
				: ["L0 lexical score is ambiguous; escalate to eligible L1/L2 adapter or clarify."],
		};
	}
}

/**
 * Optional bridge wrapping existing `src/arbitration.ts` (`/v1/systemone`) as
 * just ONE pluggable adapter in `ClassifierRegistry`. Never registered by default
 * and never mandatory.
 */
export function createArbitrationBridgeAdapter(config: {
	adapterId: string;
	label: string;
	supportedTiers: ClassificationTier[];
	billingKind: BillingKind;
	privacy: ClassifierPrivacyProfile;
	endpoint: string;
	apiKey?: string;
	model?: string;
	fetchFn?: typeof fetch;
	perCallMeteredUsd: number | null;
	perCallApiEquivalentUsd: number | null;
	expectedLatencyMs: number | null;
}): ClassifierAdapter {
	return {
		descriptor: {
			adapterId: config.adapterId,
			label: config.label,
			kind: config.privacy.egress === "local_only" ? "local_model" : "specialized_classifier",
			supportedTiers: config.supportedTiers,
			billingKind: config.billingKind,
			accountKey: config.privacy.effectiveAccount,
			privacy: config.privacy,
			costModel: {
				startupMs: null,
				startupUsdEq: null,
				perCallMeteredUsd: config.perCallMeteredUsd,
				perCallApiEquivalentUsd: config.perCallApiEquivalentUsd,
				expectedLatencyMs: config.expectedLatencyMs,
				quotaDelta: { window5hPp: null, windowWeeklyPp: null },
			},
			empiricalPerformance: {
				sampleSize: 0,
				verifiedCorrect: 0,
				verifiedRecall: null,
				wilsonLowerBound95: null,
				confidenceGrade: "none",
			},
			optional: true,
		},
		async isAvailable() {
			const hasTarget = Boolean(config.endpoint.trim());
			const needsKey = config.privacy.egress !== "local_only";
			if (!hasTarget) return { available: false, reason: "Missing endpoint" };
			if (needsKey && !config.apiKey) return { available: false, reason: "Missing API key" };
			return { available: true };
		},
		async classify(input) {
			const start = Date.now();
			const res = await arbitrateWithJev(
				{
					stateSummary: input.redactedIntentSummary,
					options: input.candidates.map((c) => ({ id: c.id, description: c.summary })),
					endpoint: config.endpoint,
					apiKey: config.apiKey,
					model: config.model,
					fetchFn: config.fetchFn,
				},
				config.apiKey ?? "",
			);
			const probs = res.rawProbabilities ?? { [res.selectedOptionId]: res.confidence };
			const selections = Object.entries(probs)
				.sort((a, b) => b[1] - a[1])
				.slice(0, input.maxSelections ?? 5)
				.map(([id, score]) => ({
					id,
					score,
					scoreKind:
						res.source === "deterministic_fallback"
							? ("heuristic_score" as const)
							: ("calibrated_probability" as const),
				}));
			const scoreKind: ScoreKind =
				res.source === "deterministic_fallback" ? "heuristic_score" : "calibrated_probability";
			return {
				adapterId: config.adapterId,
				tierExecuted: input.requiredTier,
				scoreKind,
				status: res.requiresHumanReview ? "ambiguous" : "selected",
				selections,
				topScore: selections[0]?.score ?? null,
				latencyMs: Date.now() - start,
				meteredCostUsd: config.perCallMeteredUsd,
				apiEquivalentUsd: config.perCallApiEquivalentUsd,
				requiresClarification: res.requiresHumanReview,
				warnings: res.requiresHumanReview ? [res.reason] : [],
			};
		},
	};
}

export class ClassifierRegistry {
	private readonly adapters = new Map<string, ClassifierAdapter>();
	private readonly l0Adapter: DeterministicLexicalAdapter;

	constructor(options?: { includeDefaultL0?: boolean }) {
		this.l0Adapter = new DeterministicLexicalAdapter();
		if (options?.includeDefaultL0 !== false) {
			this.register(this.l0Adapter);
		}
	}

	public register(adapter: ClassifierAdapter): void {
		this.adapters.set(adapter.descriptor.adapterId, adapter);
	}

	public unregister(adapterId: string): boolean {
		if (adapterId === this.l0Adapter.descriptor.adapterId) {
			// Level 0 deterministic adapter is always available and never removed.
			return false;
		}
		return this.adapters.delete(adapterId);
	}

	public listDescriptors(): ClassifierDescriptor[] {
		return [...this.adapters.values()]
			.map((a) => a.descriptor)
			.sort((a, b) => a.adapterId.localeCompare(b.adapterId));
	}

	/**
	 * Selects and runs the best eligible classifier for the requested precision
	 * tier. Always attempts L0 first; if L0 is insufficient and no eligible higher
	 * tier adapter passes hard gates, abstains cleanly with `requiresClarification: true`.
	 */
	public async classify(params: {
		taskId: string;
		dataClass: DataClass;
		requiredTier: ClassificationTier;
		intentText: string;
		candidates: ClassificationCandidate[];
		policy?: Partial<AdvisorPolicy>;
		accounts?: Record<string, AccountQuotaState>;
		explicitRemoteAuthorizationForD2?: boolean;
		hierarchical?: boolean;
		maxSelections?: number;
		confidenceFloor?: number;
		signal?: AbortSignal;
	}): Promise<RegistryClassificationResult> {
		const policy: AdvisorPolicy = {
			...DEFAULT_ADVISOR_POLICY,
			...params.policy,
			weights: { ...DEFAULT_ADVISOR_POLICY.weights, ...params.policy?.weights },
		};
		const accounts = params.accounts ?? {};

		const prep = minimizeClassificationInput({
			taskId: params.taskId,
			dataClass: params.dataClass,
			requiredTier: params.requiredTier,
			intentText: params.intentText,
			candidates: params.candidates,
			hierarchical: params.hierarchical,
			maxSelections: params.maxSelections,
			confidenceFloor: params.confidenceFloor,
		});

		if (!prep.ok) {
			return {
				adapterId: "registry:payload-guard",
				tierExecuted: "L0_DETERMINISTIC",
				scoreKind: "heuristic_score",
				status: "abstain",
				selections: [],
				topScore: null,
				latencyMs: 0,
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				requiresClarification: true,
				warnings: prep.violations.map((v) => v.detail),
				evaluatedAdapters: [],
				payloadMinimized: false,
				payloadViolations: prep.violations,
			};
		}

		// Step 1: Always run L0 deterministic first when available.
		const l0Out = await this.l0Adapter.classify(prep.minimized);
		if (params.requiredTier === "L0_DETERMINISTIC" || l0Out.status === "selected") {
			if (params.requiredTier === "L0_DETERMINISTIC") {
				return {
					...l0Out,
					evaluatedAdapters: [
						{ adapterId: this.l0Adapter.descriptor.adapterId, eligible: true, violations: [], score: 0 },
					],
					payloadMinimized: true,
					payloadViolations: [],
				};
			}
			// For L1/L2 requests, if L0 already found a clear unambiguous winner, save cost & latency!
			if (l0Out.status === "selected") {
				return {
					...l0Out,
					evaluatedAdapters: [
						{ adapterId: this.l0Adapter.descriptor.adapterId, eligible: true, violations: [], score: 0 },
					],
					payloadMinimized: true,
					payloadViolations: [],
				};
			}
		}

		// Step 2: Evaluate all adapters supporting the requested tier (L1 or L2).
		const traces: ClassifierSelectionTrace[] = [];
		const eligible: Array<{ adapter: ClassifierAdapter; score: number }> = [];

		for (const adapter of this.adapters.values()) {
			const desc = adapter.descriptor;
			if (!desc.supportedTiers.includes(params.requiredTier)) continue;

			const avail = await adapter.isAvailable();
			if (!avail.available) {
				traces.push({
					adapterId: desc.adapterId,
					eligible: false,
					violations: [
						{
							code: "CAPABILITY_R0_NOT_APPLICABLE",
							detail: `Adapter "${desc.adapterId}" unavailable: ${avail.reason ?? "not configured"}.`,
						},
					],
					score: null,
				});
				continue;
			}

			const violations = evaluateClassifierEligibility({
				descriptor: desc,
				dataClass: params.dataClass,
				policy,
				accounts,
				explicitRemoteAuthorizationForD2: params.explicitRemoteAuthorizationForD2,
			});

			// Empirical quality bar check when samples exist.
			const lcb =
				desc.empiricalPerformance.wilsonLowerBound95 ??
				computeWilsonLowerBound95(
					desc.empiricalPerformance.verifiedCorrect,
					desc.empiricalPerformance.sampleSize,
				);
			if (
				desc.empiricalPerformance.sampleSize > 0 &&
				lcb !== null &&
				lcb < policy.minQualityBar
			) {
				violations.push({
					code: "QUALITY_BELOW_BAR",
					detail: `Classifier "${desc.adapterId}" Wilson LCB (${lcb}) is below minQualityBar (${policy.minQualityBar}).`,
				});
			}

			if (violations.length > 0) {
				traces.push({ adapterId: desc.adapterId, eligible: false, violations, score: null });
				continue;
			}

			// Composite preference score (lower is better): startup + call cost + latency - empirical precision bonus.
			const callCost =
				desc.costModel.perCallMeteredUsd ??
				desc.costModel.perCallApiEquivalentUsd ??
				0.01;
			const startupCost = desc.costModel.startupUsdEq ?? 0;
			const latencyPenalty =
				((desc.costModel.expectedLatencyMs ?? 500) / 1000) *
				policy.weights.latencyUsdPerSecond;
			const precisionBonus = lcb !== null ? lcb * 0.05 : 0;
			const rankScore = Math.round((callCost + startupCost + latencyPenalty - precisionBonus) * 1_000_000) / 1_000_000;

			traces.push({ adapterId: desc.adapterId, eligible: true, violations: [], score: rankScore });
			eligible.push({ adapter, score: rankScore });
		}

		eligible.sort(
			(a, b) =>
				a.score - b.score ||
				a.adapter.descriptor.adapterId.localeCompare(b.adapter.descriptor.adapterId),
		);

		// Fail-closed: if L0 was ambiguous and NO higher-tier adapter is eligible -> abstain & clarify!
		if (eligible.length === 0) {
			return {
				adapterId: "registry:abstain",
				tierExecuted: "L0_DETERMINISTIC",
				scoreKind: "heuristic_score",
				status: "abstain",
				selections: l0Out.selections,
				topScore: l0Out.topScore,
				latencyMs: l0Out.latencyMs,
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				requiresClarification: true,
				warnings: [
					`L0 deterministic classification was ambiguous and no eligible ${params.requiredTier} adapter satisfied hard privacy/availability/budget/quota constraints; abstaining for clarification.`,
				],
				evaluatedAdapters: traces,
				payloadMinimized: true,
				payloadViolations: [],
			};
		}

		const chosen = eligible[0].adapter;
		const out = await chosen.classify(prep.minimized, params.signal);
		return {
			...out,
			evaluatedAdapters: traces,
			payloadMinimized: true,
			payloadViolations: [],
		};
	}
}

export function buildEmpiricalPerformance(
	verifiedCorrect: number,
	sampleSize: number,
	verifiedRecall: number | null = null,
): ClassifierDescriptor["empiricalPerformance"] {
	return {
		sampleSize,
		verifiedCorrect,
		verifiedRecall,
		wilsonLowerBound95: computeWilsonLowerBound95(verifiedCorrect, sampleSize),
		confidenceGrade: classifyConfidenceGrade(sampleSize),
	};
}
