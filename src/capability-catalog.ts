/**
 * Passive offline capability catalog for IDU-PI (`idu_do`) and PODA.
 *
 * Design patterns adapted (MIT provenance, zero vendored dependencies):
 * - Offline passive catalog snapshot: inspired by KGT24k/mcp-tool-search (MIT),
 *   hardened so plaintext secrets are NEVER serialized (`secretRefs` only).
 * - Compact 1-line parameter signatures & batch describe: inspired by
 *   smart-mcp-proxy/mcpproxy-go (MIT).
 * - Routing-only hints separated from executor schemas: inspired by
 *   ini8labs/jev-mcp-router `tool_hints.json` (MIT).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ToolEndpointPolicy } from "./routing-advisor.js";

export type CapabilityKind =
	| "local_cli"
	| "verified_artifact"
	| "mcp_tool"
	| "specialist_template";

export type OperationIntent = "read" | "write" | "destructive";

export type TrustState =
	| "pending_quarantine"
	| "approved"
	| "changed_quarantined"
	| "revoked";

export interface PermissionProfile {
	filesystem: "none" | "read_workspace" | "write_workspace" | "host";
	network: "none" | "loopback_only" | "remote_declared";
	subprocess: boolean;
}

/**
 * Explicit separation between what a capability/provider declares and what the
 * host runtime actually enforces. Declared metadata and SHA-256 hashes NEVER
 * substitute for OS-level isolation.
 */
export interface EnforcedPermissionReport {
	enforcedPermissions: PermissionProfile | null;
	osIsolationActive: boolean;
	isolationMechanism: string | null;
	notes: string[];
}

export interface CapabilitySchemaMetrics {
	serializedChars: number;
	/** Explicit token estimate only when a known estimator ran; `null` = unknown, NEVER 0. */
	estimatedTokens: number | null;
	tokenEstimator: string | null;
}

export interface CapabilityDescriptorInput {
	id?: string;
	kind: CapabilityKind;
	providerId: string;
	name: string;
	pinnedVersion: string | null;
	description: string;
	/** Optional routing-only hint seen by classifiers; does NOT mutate executor schema. */
	routingHint?: string;
	inputSchema: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	intent: OperationIntent;
	/** Only explicit `true` authorizes automatic retry on uncertain post-dispatch failures. */
	idempotent: boolean | "unknown";
	endpointPolicy: ToolEndpointPolicy;
	declaredPermissions: PermissionProfile;
	enforced?: EnforcedPermissionReport;
	/** Symbolic secret references resolved at spawn time; plaintext values are forbidden. */
	secretRefs?: string[];
	trustState?: TrustState;
	/** Optional token estimator (e.g. char/4 heuristic labeled explicitly, or real tokenizer). */
	tokenEstimator?: { name: string; estimate: (serialized: string) => number };
}

export interface CapabilityDescriptor {
	id: string;
	kind: CapabilityKind;
	providerId: string;
	name: string;
	pinnedVersion: string | null;
	description: string;
	routingHint?: string;
	compactSignature: string;
	inputSchema: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	schemaMetrics: CapabilitySchemaMetrics;
	intent: OperationIntent;
	idempotent: boolean | "unknown";
	endpointPolicy: ToolEndpointPolicy;
	declaredPermissions: PermissionProfile;
	enforced: EnforcedPermissionReport;
	secretRefs: string[];
	definitionHashSha256: string;
	trustState: TrustState;
}

export interface CatalogProviderSpec {
	providerId: string;
	kind: CapabilityKind;
	transport: "in_process" | "stdio" | "http_sse";
	command?: string;
	args?: string[];
	endpointUrl?: string;
	/** Symbolic secret names only (never plaintext secret values). */
	secretRefs: string[];
	pinnedVersion: string | null;
	spawnPolicy: "lazy" | "none";
	idleTimeoutMs: number;
}

export interface CapabilityCatalogSnapshot {
	schemaVersion: 1;
	generatedAt: string;
	catalogHashSha256: string;
	providers: Record<string, CatalogProviderSpec>;
	capabilities: CapabilityDescriptor[];
}

export interface CompactCapabilityListing {
	id: string;
	kind: CapabilityKind;
	providerId: string;
	name: string;
	intent: OperationIntent;
	idempotent: boolean | "unknown";
	trustState: TrustState;
	compactSignature: string;
	summary: string;
	definitionHashSha256: string;
}

export interface BatchDescribeResult {
	requested: number;
	returned: CapabilityDescriptor[];
	missingIds: string[];
	truncatedIds: string[];
}

/** Patterns that suggest someone tried to serialize a plaintext secret into `secretRefs`. */
const SECRET_REF_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const PLAINTEXT_SECRET_RE =
	/(?:^sk-[A-Za-z0-9_-]{8,}|^ghp_[A-Za-z0-9]{16,}|^AKIA[0-9A-Z]{16}|^AIza[0-9A-Za-z_-]{20,}|=)/;

export function assertValidSecretRefs(refs: string[] | undefined): string[] {
	if (!refs || refs.length === 0) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of refs) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		if (PLAINTEXT_SECRET_RE.test(trimmed) || !SECRET_REF_NAME_RE.test(trimmed)) {
			throw new Error(
				`Invalid secretRef "${trimmed.slice(0, 24)}": catalog accepts symbolic env/secret reference names only, never plaintext values or key=value pairs.`,
			);
		}
		if (!seen.has(trimmed)) {
			seen.add(trimmed);
			out.push(trimmed);
		}
	}
	return out;
}

/** Deterministic sorted-key JSON serialization for reproducible SHA-256 hashing. */
export function canonicalizeJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record)
		.filter((k) => record[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`).join(",")}}`;
}

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Computes the canonical SHA-256 definition hash of a capability.
 * Covers identity, version, prose, schemas, declared intent/idempotency,
 * endpoint policy, and declared permissions. Routing hints are intentionally
 * excluded because they are local router metadata, not upstream definitions.
 */
export function computeCapabilityDefinitionHash(input: {
	id: string;
	kind: CapabilityKind;
	providerId: string;
	name: string;
	pinnedVersion: string | null;
	description: string;
	inputSchema: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	intent: OperationIntent;
	idempotent: boolean | "unknown";
	endpointPolicy: ToolEndpointPolicy;
	declaredPermissions: PermissionProfile;
}): string {
	const canonicalPayload = canonicalizeJson({
		id: input.id,
		kind: input.kind,
		providerId: input.providerId,
		name: input.name,
		pinnedVersion: input.pinnedVersion,
		description: input.description,
		inputSchema: input.inputSchema,
		outputSchema: input.outputSchema ?? null,
		intent: input.intent,
		idempotent: input.idempotent,
		endpointPolicy: input.endpointPolicy,
		declaredPermissions: input.declaredPermissions,
	});
	return sha256Hex(canonicalPayload);
}

function shortSchemaType(prop: Record<string, unknown>): { label: string; lossy: boolean } {
	if (Array.isArray(prop.enum) && prop.enum.length > 0) {
		const rendered = prop.enum.slice(0, 4).map((v) => String(v)).join("|");
		return {
			label: prop.enum.length > 4 ? `enum(${rendered}|...)` : `enum(${rendered})`,
			lossy: prop.enum.length > 4,
		};
	}
	const type = typeof prop.type === "string" ? prop.type : "any";
	switch (type) {
		case "string":
			return { label: "str", lossy: Boolean(prop.pattern || prop.format) };
		case "integer":
			return { label: "int", lossy: false };
		case "number":
			return { label: "num", lossy: false };
		case "boolean":
			return { label: "bool", lossy: false };
		case "array": {
			const items =
				prop.items && typeof prop.items === "object" && !Array.isArray(prop.items)
					? shortSchemaType(prop.items as Record<string, unknown>)
					: { label: "any", lossy: true };
			return { label: `${items.label}[]`, lossy: items.lossy };
		}
		case "object":
			return { label: "obj~", lossy: true };
		default:
			return { label: `${type}~`, lossy: true };
	}
}

/**
 * Formats a compact one-line parameter signature (`a*:str, limit:int=50, cfg:obj~`)
 * marking required parameters with `*` and lossy/nested constraints with `~`.
 */
export function formatCompactSignature(inputSchema: Record<string, unknown>): string {
	const properties =
		inputSchema.properties &&
		typeof inputSchema.properties === "object" &&
		!Array.isArray(inputSchema.properties)
			? (inputSchema.properties as Record<string, unknown>)
			: null;
	if (!properties) return "()";
	const requiredSet = new Set(
		Array.isArray(inputSchema.required)
			? inputSchema.required.filter((x): x is string => typeof x === "string")
			: [],
	);
	const parts: string[] = [];
	const keys = Object.keys(properties);
	const maxProps = 8;
	for (const key of keys.slice(0, maxProps)) {
		const rawProp = properties[key];
		const propObj =
			rawProp && typeof rawProp === "object" && !Array.isArray(rawProp)
				? (rawProp as Record<string, unknown>)
				: {};
		const { label, lossy } = shortSchemaType(propObj);
		const reqMark = requiredSet.has(key) ? "*" : "";
		const lossyMark = lossy && !label.endsWith("~") ? "~" : "";
		const defPart =
			propObj.default !== undefined && typeof propObj.default !== "object"
				? `=${JSON.stringify(propObj.default)}`
				: "";
		parts.push(`${key}${reqMark}:${label}${lossyMark}${defPart}`);
	}
	if (keys.length > maxProps) {
		parts.push(`+${keys.length - maxProps} more~`);
	}
	return `(${parts.join(", ")})`;
}

export function createCapabilityDescriptor(
	input: CapabilityDescriptorInput,
): CapabilityDescriptor {
	const id = input.id?.trim() || `${input.providerId}::${input.name}`;
	const secretRefs = assertValidSecretRefs(input.secretRefs);
	const serializedSchema = canonicalizeJson({
		name: input.name,
		description: input.description,
		inputSchema: input.inputSchema,
		outputSchema: input.outputSchema ?? null,
	});
	const schemaMetrics: CapabilitySchemaMetrics = {
		serializedChars: serializedSchema.length,
		estimatedTokens: input.tokenEstimator ? input.tokenEstimator.estimate(serializedSchema) : null,
		tokenEstimator: input.tokenEstimator ? input.tokenEstimator.name : null,
	};
	const definitionHashSha256 = computeCapabilityDefinitionHash({
		id,
		kind: input.kind,
		providerId: input.providerId,
		name: input.name,
		pinnedVersion: input.pinnedVersion,
		description: input.description,
		inputSchema: input.inputSchema,
		outputSchema: input.outputSchema,
		intent: input.intent,
		idempotent: input.idempotent,
		endpointPolicy: input.endpointPolicy,
		declaredPermissions: input.declaredPermissions,
	});
	const enforced: EnforcedPermissionReport = input.enforced ?? {
		enforcedPermissions: null,
		osIsolationActive: false,
		isolationMechanism: null,
		notes: [
			"Declared permissions are unverified metadata; no OS-level enforcement is attested.",
		],
	};

	return {
		id,
		kind: input.kind,
		providerId: input.providerId,
		name: input.name,
		pinnedVersion: input.pinnedVersion,
		description: input.description,
		...(input.routingHint ? { routingHint: input.routingHint } : {}),
		compactSignature: formatCompactSignature(input.inputSchema),
		inputSchema: input.inputSchema,
		...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
		schemaMetrics,
		intent: input.intent,
		idempotent: input.idempotent,
		endpointPolicy: input.endpointPolicy,
		declaredPermissions: input.declaredPermissions,
		enforced,
		secretRefs,
		definitionHashSha256,
		trustState: input.trustState ?? "pending_quarantine",
	};
}

export function buildPassiveCatalogSnapshot(params: {
	providers: CatalogProviderSpec[];
	capabilities: CapabilityDescriptorInput[];
	generatedAt?: string;
}): CapabilityCatalogSnapshot {
	const providersMap: Record<string, CatalogProviderSpec> = {};
	for (const provider of params.providers) {
		const safeRefs = assertValidSecretRefs(provider.secretRefs);
		if (Object.prototype.hasOwnProperty.call(provider, "env")) {
			throw new Error(
				`Provider "${provider.providerId}" must not embed plaintext "env" in passive catalog; use symbolic "secretRefs" instead.`,
			);
		}
		providersMap[provider.providerId] = {
			...provider,
			secretRefs: safeRefs,
		};
	}

	const capabilities = params.capabilities
		.map((cap) => createCapabilityDescriptor(cap))
		.sort((a, b) => a.id.localeCompare(b.id));

	const ids = new Set<string>();
	for (const cap of capabilities) {
		if (ids.has(cap.id)) {
			throw new Error(`Duplicate capability id "${cap.id}" in catalog snapshot.`);
		}
		ids.add(cap.id);
	}

	const generatedAt = params.generatedAt ?? new Date().toISOString();
	const catalogHashSha256 = sha256Hex(
		canonicalizeJson({
			schemaVersion: 1,
			providers: providersMap,
			capabilities,
		}),
	);

	return {
		schemaVersion: 1,
		generatedAt,
		catalogHashSha256,
		providers: providersMap,
		capabilities,
	};
}

export function verifyCatalogSnapshotIntegrity(snapshot: CapabilityCatalogSnapshot): {
	valid: boolean;
	reason?: string;
} {
	if (snapshot.schemaVersion !== 1) {
		return { valid: false, reason: `Unsupported schemaVersion: ${String(snapshot.schemaVersion)}` };
	}
	const expected = sha256Hex(
		canonicalizeJson({
			schemaVersion: 1,
			providers: snapshot.providers,
			capabilities: snapshot.capabilities,
		}),
	);
	if (expected !== snapshot.catalogHashSha256) {
		return {
			valid: false,
			reason: `Catalog hash mismatch: expected ${expected.slice(0, 12)}, got ${snapshot.catalogHashSha256.slice(0, 12)}`,
		};
	}
	return { valid: true };
}

export function saveCatalogSnapshot(filePath: string, snapshot: CapabilityCatalogSnapshot): void {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
}

export function loadCatalogSnapshot(filePath: string): CapabilityCatalogSnapshot {
	if (!existsSync(filePath)) {
		throw new Error(`Capability catalog file not found: ${filePath}`);
	}
	const parsed = JSON.parse(readFileSync(filePath, "utf8")) as CapabilityCatalogSnapshot;
	const check = verifyCatalogSnapshotIntegrity(parsed);
	if (!check.valid) {
		throw new Error(`Capability catalog integrity check failed: ${check.reason}`);
	}
	return parsed;
}

export function listCompactCapabilities(
	snapshot: CapabilityCatalogSnapshot,
	filter?: {
		providerId?: string;
		kind?: CapabilityKind;
		trustState?: TrustState;
		intent?: OperationIntent;
	},
): CompactCapabilityListing[] {
	return snapshot.capabilities
		.filter((cap) => {
			if (filter?.providerId && cap.providerId !== filter.providerId) return false;
			if (filter?.kind && cap.kind !== filter.kind) return false;
			if (filter?.trustState && cap.trustState !== filter.trustState) return false;
			if (filter?.intent && cap.intent !== filter.intent) return false;
			return true;
		})
		.map((cap) => ({
			id: cap.id,
			kind: cap.kind,
			providerId: cap.providerId,
			name: cap.name,
			intent: cap.intent,
			idempotent: cap.idempotent,
			trustState: cap.trustState,
			compactSignature: cap.compactSignature,
			summary: (cap.routingHint ?? cap.description).slice(0, 160),
			definitionHashSha256: cap.definitionHashSha256,
		}));
}

export function describeCapabilitiesBatch(
	snapshot: CapabilityCatalogSnapshot,
	ids: string[],
	maxBatch = 5,
): BatchDescribeResult {
	const byId = new Map(snapshot.capabilities.map((c) => [c.id, c]));
	const uniqueIds: string[] = [];
	const seen = new Set<string>();
	for (const raw of ids) {
		const id = raw.trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		uniqueIds.push(id);
	}
	const allowedIds = uniqueIds.slice(0, Math.max(1, maxBatch));
	const truncatedIds = uniqueIds.slice(Math.max(1, maxBatch));
	const returned: CapabilityDescriptor[] = [];
	const missingIds: string[] = [];
	for (const id of allowedIds) {
		const found = byId.get(id);
		if (found) returned.push(found);
		else missingIds.push(id);
	}
	return {
		requested: uniqueIds.length,
		returned,
		missingIds,
		truncatedIds,
	};
}

/**
 * Aggregates real serialized schema characters and estimated tokens (if known)
 * across a subset of capabilities so adaptive bypass can compare real payload
 * footprint rather than hardcoded tool-count heuristics.
 */
export function measureCatalogSurface(capabilities: CapabilityDescriptor[]): {
	count: number;
	totalSerializedChars: number;
	totalEstimatedTokens: number | null;
	unknownTokenCount: number;
} {
	let totalSerializedChars = 0;
	let totalEstimatedTokens = 0;
	let unknownTokenCount = 0;
	for (const cap of capabilities) {
		totalSerializedChars += cap.schemaMetrics.serializedChars;
		if (cap.schemaMetrics.estimatedTokens === null) {
			unknownTokenCount += 1;
		} else {
			totalEstimatedTokens += cap.schemaMetrics.estimatedTokens;
		}
	}
	return {
		count: capabilities.length,
		totalSerializedChars,
		totalEstimatedTokens: unknownTokenCount === 0 ? totalEstimatedTokens : null,
		unknownTokenCount,
	};
}
