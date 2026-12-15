/**
 * PODA P07.2 — non-generative service identity metadata collection and
 * pre/post task-run comparison for the bounded service-window proposal.
 *
 * Only non-generative official interfaces are read:
 * - CommandCode GET /provider/v1/models
 * - local CLI/catalog metadata
 * - Pi native assistant message metadata from authorized local sessions
 *
 * It never calls an inference endpoint and never asks the model to identify
 * its revision.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
	P07_EXECUTOR,
	P07_OPTIONAL_SKILL_ID,
	P07_POLICY_VERSION,
	canonicalizeP07Json,
	sha256P07Canonical,
} from "./p07-policy.js";

export interface P07CommandCodeCatalogModelEntry {
	readonly id: string;
	readonly object: string | null;
	readonly created: number | null;
	readonly owned_by: string | null;
	readonly name: string | null;
	readonly context_length: number | null;
	readonly supported_endpoints: readonly string[];
	readonly aliases?: readonly string[];
	readonly behaviorProfile?: string | null;
	readonly reasoningEfforts?: readonly string[];
	readonly rawSha256: string;
	/** Hash covering stable model metadata while excluding the volatile catalog `created` refresh timestamp. */
	readonly stableSha256: string;
}

export interface P07CommandCodeCatalogEvidence {
	readonly sourceUrl: string;
	readonly fetchedAt: string;
	readonly httpStatus: number | null;
	readonly modelPresent: boolean;
	readonly model: P07CommandCodeCatalogModelEntry | null;
	readonly dataCount: number | null;
	readonly explicitRevisionFieldPaths: readonly string[];
	readonly hasExplicitRevisionMetadata: boolean;
	readonly error: string | null;
}

function findRevisionFieldPaths(value: unknown, prefix = ""): string[] {
	const out: string[] = [];
	if (value === null || typeof value !== "object") return out;
	if (Array.isArray(value)) {
		value.forEach((v, i) => out.push(...findRevisionFieldPaths(v, `${prefix}[${i}]`)));
		return out;
	}
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		const path = prefix ? `${prefix}.${k}` : k;
		if (/(revision|version|checkpoint|snapshot)/i.test(k)) out.push(path);
		out.push(...findRevisionFieldPaths(v, path));
	}
	return out;
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export async function collectP07CommandCodeCatalogEvidence(params: {
	endpoint?: string;
	requestedModel?: string;
	fetchFn?: typeof fetch;
	nowFn?: () => string;
	/** Network timeout for the non-generative catalog GET (default 15s). */
	timeoutMs?: number;
} = {}): Promise<P07CommandCodeCatalogEvidence> {
	const endpoint = params.endpoint ?? P07_EXECUTOR.endpoint;
	const requestedModel = params.requestedModel ?? P07_EXECUTOR.requestedModel;
	const sourceUrl = `${endpoint.replace(/\/+$/, "")}/models`;
	const fetchedAt = (params.nowFn ?? (() => new Date().toISOString()))();
	const fetchFn = params.fetchFn ?? fetch;
	const timeoutMs = params.timeoutMs ?? 15_000;
	let httpStatus: number | null = null;
	try {
		const res = await fetchFn(sourceUrl, {
			method: "GET",
			headers: { accept: "application/json" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		httpStatus = res.status;
		if (res.status !== 200) {
			return {
				sourceUrl,
				fetchedAt,
				httpStatus,
				modelPresent: false,
				model: null,
				dataCount: null,
				explicitRevisionFieldPaths: [],
				hasExplicitRevisionMetadata: false,
				error: `catalog endpoint returned HTTP ${res.status}`,
			};
		}
		const body = (await res.json()) as { data?: unknown };
		const data = Array.isArray(body?.data) ? body.data : [];
		const hit = data.find(
			(item): item is Record<string, unknown> =>
				Boolean(item) &&
				typeof item === "object" &&
				!Array.isArray(item) &&
				typeof (item as Record<string, unknown>).id === "string" &&
				(item as Record<string, unknown>).id === requestedModel,
		);
		if (!hit) {
			return {
				sourceUrl,
				fetchedAt,
				httpStatus,
				modelPresent: false,
				model: null,
				dataCount: data.length,
				explicitRevisionFieldPaths: [],
				hasExplicitRevisionMetadata: false,
				error: `requested model ${requestedModel} absent from catalog`,
			};
		}
		const explicitRevisionFieldPaths = findRevisionFieldPaths(hit);
		const { created: _volatileCreated, ...stableEntry } = hit;
		const model: P07CommandCodeCatalogModelEntry = {
			id: String(hit.id),
			object: typeof hit.object === "string" ? hit.object : null,
			created: typeof hit.created === "number" && Number.isFinite(hit.created) ? hit.created : null,
			owned_by: typeof hit.owned_by === "string" ? hit.owned_by : null,
			name: typeof hit.name === "string" ? hit.name : null,
			context_length:
				typeof hit.context_length === "number" && Number.isFinite(hit.context_length)
					? hit.context_length
					: null,
			supported_endpoints: asStringArray(hit.supported_endpoints),
			...(Array.isArray(hit.aliases) ? { aliases: asStringArray(hit.aliases) } : {}),
			...(typeof hit.behaviorProfile === "string" ? { behaviorProfile: hit.behaviorProfile } : {}),
			...(Array.isArray(hit.reasoningEfforts) ? { reasoningEfforts: asStringArray(hit.reasoningEfforts) } : {}),
			rawSha256: sha256P07Canonical(hit),
			stableSha256: sha256P07Canonical(stableEntry),
		};
		return {
			sourceUrl,
			fetchedAt,
			httpStatus,
			modelPresent: true,
			model,
			dataCount: data.length,
			explicitRevisionFieldPaths,
			hasExplicitRevisionMetadata: explicitRevisionFieldPaths.length > 0,
			error: null,
		};
	} catch (err) {
		return {
			sourceUrl,
			fetchedAt,
			httpStatus,
			modelPresent: false,
			model: null,
			dataCount: null,
			explicitRevisionFieldPaths: [],
			hasExplicitRevisionMetadata: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export interface P07PiAssistantResponseMetadata {
	readonly provider: string | null;
	readonly model: string | null;
	readonly responseModel: string | null;
	readonly responseId: string | null;
	readonly api: string | null;
	readonly stopReason: string | null;
	readonly thinkingLevel: string | null;
	readonly timestampMs: number | null;
	readonly usage: {
		readonly input: number | null;
		readonly output: number | null;
		readonly cacheRead: number | null;
		readonly cacheWrite: number | null;
		readonly totalTokens: number | null;
	} | null;
}

function numOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Extracts non-secret assistant response metadata from Pi native session
 * entries (parsed JSON objects from the authorized session JSONL file).
 */
export function extractP07PiAssistantResponseMetadata(
	entries: readonly unknown[],
): P07PiAssistantResponseMetadata[] {
	const out: P07PiAssistantResponseMetadata[] = [];
	for (const entry of entries) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const e = entry as Record<string, unknown>;
		if (e.type !== "message") continue;
		const msg = e.message;
		if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
		const m = msg as Record<string, unknown>;
		if (m.role !== "assistant") continue;
		const rawUsage =
			m.usage && typeof m.usage === "object" && !Array.isArray(m.usage)
				? (m.usage as Record<string, unknown>)
				: null;
		out.push({
			provider: typeof m.provider === "string" ? m.provider : null,
			model: typeof m.model === "string" ? m.model : null,
			responseModel: typeof m.responseModel === "string" ? m.responseModel : null,
			responseId: typeof m.responseId === "string" ? m.responseId : null,
			api: typeof m.api === "string" ? m.api : null,
			stopReason: typeof m.stopReason === "string" ? m.stopReason : null,
			thinkingLevel: typeof m.thinkingLevel === "string" ? m.thinkingLevel : null,
			timestampMs: numOrNull(m.timestamp),
			usage: rawUsage
				? {
						input: numOrNull(rawUsage.input),
						output: numOrNull(rawUsage.output),
						cacheRead: numOrNull(rawUsage.cacheRead),
						cacheWrite: numOrNull(rawUsage.cacheWrite),
						totalTokens: numOrNull(rawUsage.totalTokens),
					}
				: null,
		});
	}
	return out;
}

export function readP07PiSessionEntries(sessionFilePath: string): unknown[] {
	if (!existsSync(sessionFilePath)) return [];
	const lines = readFileSync(sessionFilePath, "utf8").split(/\r?\n/).filter((l) => l.trim());
	const entries: unknown[] = [];
	for (const line of lines) {
		try {
			entries.push(JSON.parse(line) as unknown);
		} catch {
			// Ignore malformed/torn lines; caller records missing metadata honestly.
		}
	}
	return entries;
}

function extractRevisionFromString(value: string | null | undefined): string | null {
	if (!value) return null;
	const m = /(?:^|[-_/])v?(\d{4})(?=$|[-_/])/i.exec(value);
	return m ? m[1] : null;
}

export function inferP07ObservedRevisionFromMetadata(params: {
	explicitRevisionFieldValues?: readonly string[];
	responseMetadata?: readonly P07PiAssistantResponseMetadata[];
}): {
	status: "known" | "unknown";
	value: string | null;
	evidenceSource: string | null;
	certainty: "explicit_field" | "response_clue_only" | "unknown";
} {
	for (const v of params.explicitRevisionFieldValues ?? []) {
		const t = v.trim();
		if (t) {
			return {
				status: "known",
				value: t,
				evidenceSource: "provider_explicit_revision_field",
				certainty: "explicit_field",
			};
		}
	}
	for (const m of params.responseMetadata ?? []) {
		const fromResponseModel = extractRevisionFromString(m.responseModel);
		if (fromResponseModel) {
			return {
				status: "known",
				value: fromResponseModel,
				evidenceSource: `pi_responseModel:${m.responseModel}`,
				certainty: "response_clue_only",
			};
		}
	}
	return { status: "unknown", value: null, evidenceSource: null, certainty: "unknown" };
}

export interface P07ServiceIdentitySnapshot {
	readonly schemaVersion: 1;
	readonly capturedAt: string;
	readonly phase: "preflight" | "before_task_run" | "after_task_run" | "before_turn" | "after_turn";
	readonly serviceIdentity: {
		readonly provider: string;
		readonly endpoint: string;
		readonly accountLabel: string;
		readonly subscriptionLabel: string;
		readonly credentialEnvIsolationVerified: boolean;
		readonly requestedAlias: string;
		readonly harness: string;
		readonly harnessVersion: string;
		readonly effort: string | null;
		readonly serviceTier: string | null;
		readonly tools: readonly string[];
		readonly baseConfigurationSha256: string;
		readonly announcedRevision: {
			readonly label: string | null;
			readonly source: string | null;
			readonly proofOfEffectiveRevision: false;
		};
		readonly observedRevision: {
			readonly status: "known" | "unknown";
			readonly value: string | null;
			readonly evidenceSource: string | null;
			readonly certainty: "explicit_field" | "response_clue_only" | "unknown";
		};
		readonly evidenceClasses: {
			readonly accountLabel: "operator_declared_not_independently_observed";
			readonly subscriptionLabel: "operator_declared_not_independently_observed";
			readonly catalogMetadata: "observed_via_non_generative_get";
			readonly responseMetadata: "observed_from_pi_session_when_present";
			readonly effectiveRevision: "unknown_or_clue_only_unless_explicit_provider_field";
		};
		readonly catalogEvidence: {
			readonly sourceUrl: string;
			readonly httpStatus: number | null;
			readonly modelPresent: boolean;
			readonly modelEntrySha256: string | null;
			readonly modelEntryRawSha256: string | null;
			readonly modelName: string | null;
			readonly modelCreated: number | null;
			readonly modelCreatedVolatilityNote: string;
			readonly supportedEndpoints: readonly string[];
			readonly explicitRevisionFieldPaths: readonly string[];
			readonly hasExplicitRevisionMetadata: boolean;
			readonly error: string | null;
		};
		readonly availableEvidence: readonly string[];
		readonly experimentalWindow: {
			readonly windowId: string;
			readonly startedAt: string;
			readonly endedAt: string | null;
			readonly sequentialOnly: true;
			readonly taskRunKey: string | null;
		};
	};
	readonly responseMetadata: readonly P07PiAssistantResponseMetadata[];
	readonly fallbackDetected: boolean;
	readonly fallbackReasons: readonly string[];
	readonly identityFingerprintSha256: string;
}

export function buildP07ServiceIdentitySnapshot(params: {
	capturedAt: string;
	phase: P07ServiceIdentitySnapshot["phase"];
	accountLabel: string;
	subscriptionLabel: string;
	credentialEnvIsolationVerified: boolean;
	harnessVersion: string;
	endpoint?: string;
	requestedAlias?: string;
	effort?: string | null;
	serviceTier?: string | null;
	tools?: readonly string[];
	catalog: P07CommandCodeCatalogEvidence;
	announcedRevision?: { label: string; source: string };
	explicitRevisionFieldValues?: readonly string[];
	responseMetadata?: readonly P07PiAssistantResponseMetadata[];
	experimentalWindow: {
		windowId: string;
		startedAt: string;
		endedAt?: string | null;
		taskRunKey?: string | null;
	};
}): P07ServiceIdentitySnapshot {
	const endpoint = params.endpoint ?? P07_EXECUTOR.endpoint;
	const requestedAlias = params.requestedAlias ?? P07_EXECUTOR.requestedModel;
	const tools = [...(params.tools ?? ["read", "edit", "write", "bash"])];
	const baseConfig = {
		provider: P07_EXECUTOR.provider,
		endpoint,
		harness: P07_EXECUTOR.harness,
		harnessVersion: params.harnessVersion,
		requestedAlias,
		effort: params.effort ?? null,
		serviceTier: params.serviceTier ?? null,
		tools,
		basePromptPolicy: "identical_across_profiles",
	};
	const responseMetadata = [...(params.responseMetadata ?? [])];
	const observed = inferP07ObservedRevisionFromMetadata({
		explicitRevisionFieldValues: params.explicitRevisionFieldValues,
		responseMetadata,
	});
	const fallbackReasons: string[] = [];
	for (const m of responseMetadata) {
		if (m.provider && m.provider.toLowerCase() !== P07_EXECUTOR.provider.toLowerCase()) {
			fallbackReasons.push(`response provider ${m.provider} != expected ${P07_EXECUTOR.provider}`);
		}
		if (m.model && m.model !== requestedAlias) {
			const normExpected = requestedAlias.split("/").pop() ?? requestedAlias;
			const normModel = m.model.split("/").pop() ?? m.model;
			if (normModel !== normExpected) {
				fallbackReasons.push(`response model ${m.model} != requested ${requestedAlias}`);
			}
		}
	}
	const announced = params.announcedRevision ?? {
		label: "V4.1-Flash-1214",
		source: "https://api-docs.deepseek.com/updates/ (2026-12-14)",
	};
	const serviceIdentity = {
		provider: P07_EXECUTOR.provider,
		endpoint,
		accountLabel: params.accountLabel,
		subscriptionLabel: params.subscriptionLabel,
		credentialEnvIsolationVerified: params.credentialEnvIsolationVerified,
		requestedAlias,
		harness: P07_EXECUTOR.harness,
		harnessVersion: params.harnessVersion,
		effort: params.effort ?? null,
		serviceTier: params.serviceTier ?? null,
		tools,
		baseConfigurationSha256: sha256P07Canonical(baseConfig),
		announcedRevision: {
			label: announced.label,
			source: announced.source,
			proofOfEffectiveRevision: false as const,
		},
		observedRevision: observed,
		evidenceClasses: {
			accountLabel: "operator_declared_not_independently_observed" as const,
			subscriptionLabel: "operator_declared_not_independently_observed" as const,
			catalogMetadata: "observed_via_non_generative_get" as const,
			responseMetadata: "observed_from_pi_session_when_present" as const,
			effectiveRevision: "unknown_or_clue_only_unless_explicit_provider_field" as const,
		},
		catalogEvidence: {
			sourceUrl: params.catalog.sourceUrl,
			httpStatus: params.catalog.httpStatus,
			modelPresent: params.catalog.modelPresent,
			modelEntrySha256: params.catalog.model?.stableSha256 ?? null,
			modelEntryRawSha256: params.catalog.model?.rawSha256 ?? null,
			modelName: params.catalog.model?.name ?? null,
			modelCreated: params.catalog.model?.created ?? null,
			modelCreatedVolatilityNote:
				"Catalog `created` is excluded from stable identity comparison: observed to track catalog fetch/refresh time, not a model revision.",
			supportedEndpoints: params.catalog.model?.supported_endpoints ?? [],
			explicitRevisionFieldPaths: params.catalog.explicitRevisionFieldPaths,
			hasExplicitRevisionMetadata: params.catalog.hasExplicitRevisionMetadata,
			error: params.catalog.error,
		},
		availableEvidence: [
			`catalog:${params.catalog.sourceUrl}:http=${params.catalog.httpStatus ?? "null"}:model=${params.catalog.modelPresent ? "present" : "absent"}`,
			`observedRevision:${observed.status}${observed.value ? `:${observed.value}` : ""}`,
			`catalogExplicitRevisionFields:${params.catalog.explicitRevisionFieldPaths.length}`,
			`responseMetadataAssistantCount:${responseMetadata.length}`,
		],
		experimentalWindow: {
			windowId: params.experimentalWindow.windowId,
			startedAt: params.experimentalWindow.startedAt,
			endedAt: params.experimentalWindow.endedAt ?? null,
			sequentialOnly: true as const,
			taskRunKey: params.experimentalWindow.taskRunKey ?? null,
		},
	};
	const envelopeWithoutHash = {
		schemaVersion: 1 as const,
		capturedAt: params.capturedAt,
		phase: params.phase,
		serviceIdentity,
		responseMetadata,
		fallbackDetected: fallbackReasons.length > 0,
		fallbackReasons,
	};
	const normalized = JSON.parse(JSON.stringify(envelopeWithoutHash)) as Omit<
		P07ServiceIdentitySnapshot,
		"identityFingerprintSha256"
	>;
	return Object.freeze({
		...normalized,
		identityFingerprintSha256: sha256P07Canonical(normalized),
	});
}

/**
 * Stable comparison payload excluding timestamps, counters, response ids,
 * usage and catalog fetch times. Any difference in observable service
 * identity/configuration/revision/explicit metadata requires stopping the block.
 */
export function projectP07ServiceIdentityForComparison(
	snapshot: P07ServiceIdentitySnapshot,
): Record<string, unknown> {
	const s = snapshot.serviceIdentity;
	return {
		provider: s.provider,
		endpoint: s.endpoint,
		accountLabel: s.accountLabel,
		subscriptionLabel: s.subscriptionLabel,
		credentialEnvIsolationVerified: s.credentialEnvIsolationVerified,
		requestedAlias: s.requestedAlias,
		harness: s.harness,
		harnessVersion: s.harnessVersion,
		effort: s.effort,
		serviceTier: s.serviceTier,
		tools: s.tools,
		baseConfigurationSha256: s.baseConfigurationSha256,
		announcedRevision: s.announcedRevision,
		observedRevision: s.observedRevision,
		evidenceClasses: s.evidenceClasses,
		catalog: {
			sourceUrl: s.catalogEvidence.sourceUrl,
			httpStatus: s.catalogEvidence.httpStatus,
			modelPresent: s.catalogEvidence.modelPresent,
			modelEntrySha256: s.catalogEvidence.modelEntrySha256,
			modelName: s.catalogEvidence.modelName,
			supportedEndpoints: s.catalogEvidence.supportedEndpoints,
			explicitRevisionFieldPaths: s.catalogEvidence.explicitRevisionFieldPaths,
			hasExplicitRevisionMetadata: s.catalogEvidence.hasExplicitRevisionMetadata,
			error: s.catalogEvidence.error,
		},
		fallbackDetected: snapshot.fallbackDetected,
		fallbackReasons: [...snapshot.fallbackReasons].sort(),
		window: {
			windowId: s.experimentalWindow.windowId,
			startedAt: s.experimentalWindow.startedAt,
		},
	};
}

export interface P07ServiceIdentityComparison {
	readonly consistent: boolean;
	readonly stopBlockRequired: boolean;
	readonly reasons: string[];
	readonly changedFieldPaths: string[];
	readonly silentUnobservableUpdateCaveat: string;
}

export function compareP07ServiceIdentitySnapshots(
	before: P07ServiceIdentitySnapshot,
	after: P07ServiceIdentitySnapshot,
): P07ServiceIdentityComparison {
	const a = projectP07ServiceIdentityForComparison(before);
	const b = projectP07ServiceIdentityForComparison(after);
	const changedFieldPaths: string[] = [];
	const walk = (x: unknown, y: unknown, path: string): void => {
		if (JSON.stringify(x) === JSON.stringify(y)) return;
		if (
			x !== null &&
			y !== null &&
			typeof x === "object" &&
			typeof y === "object" &&
			!Array.isArray(x) &&
			!Array.isArray(y)
		) {
			const keys = new Set([
				...Object.keys(x as Record<string, unknown>),
				...Object.keys(y as Record<string, unknown>),
			]);
			for (const k of [...keys].sort()) {
				walk(
					(x as Record<string, unknown>)[k],
					(y as Record<string, unknown>)[k],
					path ? `${path}.${k}` : k,
				);
			}
			return;
		}
		changedFieldPaths.push(path || "$");
	};
	walk(a, b, "");
	const reasons = changedFieldPaths.map((p) => `observable service identity/config/revision metadata changed at ${p}`);
	if (after.fallbackDetected && !before.fallbackDetected) {
		reasons.push(`fallback detected after run: ${after.fallbackReasons.join("; ")}`);
	}
	if (after.fallbackDetected && before.fallbackDetected) {
		for (const r of after.fallbackReasons) reasons.push(`fallback remains observable: ${r}`);
	}
	return {
		consistent: reasons.length === 0,
		stopBlockRequired: reasons.length > 0,
		reasons: [...new Set(reasons)],
		changedFieldPaths,
		silentUnobservableUpdateCaveat:
			"Even when before/after observable metadata is identical, a silent unobservable upstream revision update may still have occurred; these experiences are not evidence of a specific revision.",
	};
}

export function findP07LatestPiSessionFile(
	sessionDir: string,
	preferredNativeSessionId?: string | null,
): string | null {
	if (!existsSync(sessionDir)) return null;
	const files = readdirSync(sessionDir)
		.filter((f) => f.endsWith(".jsonl"))
		.map((f) => {
			const full = join(sessionDir, f);
			return { full, base: f, mtimeMs: statSync(full).mtimeMs };
		})
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
	if (files.length === 0) return null;
	if (preferredNativeSessionId) {
		const hit = files.find((f) => basename(f.base).includes(preferredNativeSessionId));
		if (hit) return hit.full;
	}
	return files[0].full;
}

export function responseIdentitySignatureFromMetadata(
	m: P07PiAssistantResponseMetadata,
): string {
	return JSON.stringify({
		provider: m.provider,
		model: m.model,
		responseModel: m.responseModel,
	});
}

export function compareP07ResponseIdentityStability(
	baselineSignatures: readonly string[],
	observed: readonly P07PiAssistantResponseMetadata[],
): { stable: boolean; signatures: string[]; reasons: string[] } {
	const current = [...new Set(observed.map(responseIdentitySignatureFromMetadata))].sort();
	const reasons: string[] = [];
	if (current.length > 1) {
		reasons.push(`multiple response identity signatures observed within window: ${current.join(" | ")}`);
	}
	if (baselineSignatures.length > 0 && JSON.stringify([...baselineSignatures].sort()) !== JSON.stringify(current)) {
		reasons.push(
			`response identity signature changed from ${JSON.stringify([...baselineSignatures].sort())} to ${JSON.stringify(current)}`,
		);
	}
	return { stable: reasons.length === 0, signatures: current, reasons };
}

export function serializeP07ServiceIdentityEvidence(snapshot: P07ServiceIdentitySnapshot): string {
	return canonicalizeP07Json(snapshot);
}

/** Ensure the identity snapshot belongs to a plausible P07 service-window run (no secrets/raw paths). */
export function validateP07ServiceIdentitySnapshot(snapshot: P07ServiceIdentitySnapshot): {
	valid: boolean;
	reasons: string[];
} {
	const reasons: string[] = [];
	const s = snapshot.serviceIdentity;
	if (s.provider !== P07_EXECUTOR.provider) reasons.push(`provider ${s.provider} != ${P07_EXECUTOR.provider}`);
	if (s.endpoint !== P07_EXECUTOR.endpoint) reasons.push(`endpoint ${s.endpoint} != ${P07_EXECUTOR.endpoint}`);
	if (s.requestedAlias !== P07_EXECUTOR.requestedModel) {
		reasons.push(`requested alias ${s.requestedAlias} != ${P07_EXECUTOR.requestedModel}`);
	}
	if (!s.accountLabel.trim()) reasons.push("accountLabel missing");
	if (!s.subscriptionLabel.trim()) reasons.push("subscriptionLabel missing");
	if (
		/(api[_-]?key|bearer|secret|token=|sk-[a-z0-9])/i.test(s.accountLabel) ||
		/(api[_-]?key|bearer|secret|token=|sk-[a-z0-9])/i.test(s.subscriptionLabel)
	) {
		reasons.push("account/subscription label appears unsanitized");
	}
	if (!s.credentialEnvIsolationVerified) reasons.push("credential env isolation not verified");
	if (s.announcedRevision.proofOfEffectiveRevision !== false) {
		reasons.push("announced revision must not be marked as effective-revision proof");
	}
	if (s.observedRevision.status === "known" && !s.observedRevision.value) {
		reasons.push("known observedRevision requires a value");
	}
	if (!s.catalogEvidence.modelPresent || s.catalogEvidence.error) {
		reasons.push(`catalog evidence invalid: ${s.catalogEvidence.error ?? "model absent"}`);
	}
	if (!s.experimentalWindow.windowId || !s.experimentalWindow.startedAt) {
		reasons.push("experimental window identity/time missing");
	}
	if (snapshot.fallbackDetected) {
		reasons.push(`fallback detected: ${snapshot.fallbackReasons.join("; ")}`);
	}
	const { identityFingerprintSha256, ...body } = snapshot;
	if (sha256P07Canonical(body) !== identityFingerprintSha256) {
		reasons.push("identity snapshot fingerprint mismatch");
	}
	return { valid: reasons.length === 0, reasons };
}

export const P07_SERVICE_WINDOW_SILENT_UPDATE_CAVEAT =
	"CommandCode does not expose a pinnable revision; before/after metadata equality cannot prove absence of an unobservable silent upstream update." as const;

export const P07_SERVICE_IDENTITY_SKILL_CONTEXT = Object.freeze({
	optionalSkillId: P07_OPTIONAL_SKILL_ID,
	policyVersion: P07_POLICY_VERSION,
});
