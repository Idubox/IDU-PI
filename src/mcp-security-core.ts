/**
 * Offline security core for capability quarantine, TOCTOU drift verification,
 * policy-based egress/permission gates, and asymmetric administrative control.
 *
 * Key security invariants:
 * 1. An approved SHA-256 hash proves definition stability ONLY — NEVER runtime safety
 *    and NEVER substitutes for OS-level isolation.
 * 2. Administrative approval CANNOT rely solely on `IDU_WORKER` or interactive TTY.
 *    Live execution approval stays DISABLED unless an agent-independent authorization
 *    authority AND out-of-band protected policy storage are verified.
 * 3. Agents/workers may tighten security (quarantine a capability), NEVER relax it
 *    (approve, unquarantine, or drop mandatory controls).
 * 4. Declared permissions are strictly separated from runtime-enforced permissions.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "./config-defaults.js";
import {
	computeCapabilityDefinitionHash,
	type CapabilityDescriptor,
	type EnforcedPermissionReport,
	type OperationIntent,
	type PermissionProfile,
	type TrustState,
} from "./capability-catalog.js";
import {
	scanCapabilityDefinitionOffline,
	type OfflineScanFinding,
} from "./security-detect-offline.js";
import type { DataClass, GateViolation, ToolEndpointPolicy } from "./routing-advisor.js";

export interface TrustLedgerEntry {
	capabilityId: string;
	trustState: TrustState;
	approvedHashSha256: string | null;
	approvedVersion: string | null;
	approvedEndpointPolicy: ToolEndpointPolicy | null;
	approvedDeclaredPermissions: PermissionProfile | null;
	updatedAt: string;
	updatedBy: string;
	reason: string;
	lastScan: OfflineScanFinding | null;
}

export interface SecurityTrustLedger {
	schemaVersion: 1;
	entries: Record<string, TrustLedgerEntry>;
}

/**
 * Agent-independent approval proof. Because a local JSON file writable by the
 * agent process cannot guarantee tamper resistance on its own, live approval
 * stays DISABLED until an out-of-band authority (`storageProtectedOutOfBand: true`)
 * verifies a signed operator token independent of the agent process.
 */
export interface OperatorApprovalProof {
	operatorId: string;
	capabilityId: string;
	definitionHashSha256: string;
	nonce: string;
	issuedAt: string;
	signatureHex: string;
}

export interface IndependentApprovalAuthority {
	/** Must be `true` ONLY when policy storage is protected from agent writes out-of-band. */
	readonly storageProtectedOutOfBand: boolean;
	verifyApprovalProof(proof: OperatorApprovalProof): { valid: boolean; reason?: string };
}

export interface ApprovalActionResult {
	ok: boolean;
	code:
		| "APPROVED"
		| "APPROVAL_DISABLED_NO_INDEPENDENT_AUTH"
		| "APPROVAL_FORBIDDEN_FROM_AGENT"
		| "APPROVAL_PROOF_INVALID"
		| "APPROVAL_BLOCKED_HARD_FINDING";
	reason: string;
	entry?: TrustLedgerEntry;
}

export interface InvocationSecurityVerdict {
	allowed: boolean;
	trustState: TrustState;
	violations: GateViolation[];
	securityFindings: OfflineScanFinding;
	/** Explicit reminder that static hashes do NOT prove safe runtime behavior. */
	runtimeBehaviorNotProvenByHash: true;
	declaredPermissions: PermissionProfile;
	enforcedPermissions: EnforcedPermissionReport;
}

export interface InvocationSecurityInput {
	capability: CapabilityDescriptor;
	liveDescriptor?: CapabilityDescriptor | null;
	peerCapabilities?: readonly CapabilityDescriptor[];
	/** Effective data class derived by the control plane (NEVER lowered by caller). */
	effectiveDataClass: DataClass;
	/** Effective max intent authorized by the control plane (NEVER escalated by caller). */
	maxAuthorizedIntent: OperationIntent;
	/** Effective ZDR requirement for private remote endpoints. */
	requireZdrForPrivate: boolean;
	/** Explicit remote authorization for D2 when applicable. */
	explicitRemoteAuthorizationForD2?: boolean;
}

const INTENT_RANK: Record<OperationIntent, number> = {
	read: 0,
	write: 1,
	destructive: 2,
};

export function compareIntentSeverity(a: OperationIntent, b: OperationIntent): number {
	return INTENT_RANK[a] - INTENT_RANK[b];
}

export function getSecurityLedgerPath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "security", "capability-trust-ledger.json");
}

export function createEmptyTrustLedger(): SecurityTrustLedger {
	return { schemaVersion: 1, entries: {} };
}

export function loadTrustLedger(filePath = getSecurityLedgerPath()): SecurityTrustLedger {
	if (!existsSync(filePath)) return createEmptyTrustLedger();
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as SecurityTrustLedger;
		if (parsed?.schemaVersion === 1 && parsed.entries && typeof parsed.entries === "object") {
			return parsed;
		}
	} catch {
		// Fail closed on corrupted ledger: treat all capabilities as pending quarantine.
	}
	return createEmptyTrustLedger();
}

export function saveTrustLedger(
	ledger: SecurityTrustLedger,
	filePath = getSecurityLedgerPath(),
): void {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

/**
 * Helper for creating an out-of-band HMAC-SHA256 operator authority (used in
 * controlled tests or future OS-protected daemon/keychain setups where the
 * signing secret and ledger store are inaccessible to agent processes).
 */
export function createHmacApprovalAuthority(params: {
	sharedSecret: string;
	storageProtectedOutOfBand: boolean;
}): {
	authority: IndependentApprovalAuthority;
	sign: (payload: Omit<OperatorApprovalProof, "signatureHex">) => OperatorApprovalProof;
} {
	const computeSig = (p: Omit<OperatorApprovalProof, "signatureHex">): string =>
		createHmac("sha256", params.sharedSecret)
			.update(
				`${p.operatorId}|${p.capabilityId}|${p.definitionHashSha256}|${p.nonce}|${p.issuedAt}`,
				"utf8",
			)
			.digest("hex");

	return {
		sign(payload) {
			return { ...payload, signatureHex: computeSig(payload) };
		},
		authority: {
			storageProtectedOutOfBand: params.storageProtectedOutOfBand,
			verifyApprovalProof(proof) {
				if (!proof.operatorId.trim() || !proof.nonce.trim()) {
					return { valid: false, reason: "Missing operatorId or nonce in approval proof." };
				}
				const expected = Buffer.from(computeSig(proof), "hex");
				const actual = Buffer.from(proof.signatureHex, "hex");
				if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
					return { valid: false, reason: "Approval proof signature mismatch." };
				}
				return { valid: true };
			},
		},
	};
}

function evaluateEndpointPrivacy(
	policy: ToolEndpointPolicy,
	dataClass: DataClass,
	requireZdrForPrivate: boolean,
	explicitRemoteAuthorizationForD2: boolean,
): GateViolation[] {
	const violations: GateViolation[] = [];
	if (dataClass === "D0") return violations;

	if (dataClass === "D3") {
		if (policy.egress !== "local_only" || !policy.policyVerified) {
			violations.push({
				code: "PRIVACY_D3_FORBIDDEN",
				detail: `Tool "${policy.name}" cannot receive D3 secrets/credentials without verified local_only isolation.`,
			});
		}
		return violations;
	}

	// D1 / D2: privacy is policy-based, NOT location-based.
	if (policy.egress === "unknown") {
		violations.push({
			code: "PRIVACY_UNVERIFIED_POLICY",
			detail: `Tool "${policy.name}" has unknown effective egress (unverified localhost or undeclared network); blocked fail-closed for ${dataClass}.`,
		});
		return violations;
	}

	if (policy.egress === "local_only") {
		if (!policy.policyVerified) {
			violations.push({
				code: "PRIVACY_UNVERIFIED_POLICY",
				detail: `Tool "${policy.name}" claims local_only egress without verification; blocked for ${dataClass}.`,
			});
		}
		return violations;
	}

	// Remote endpoint on D1/D2: allowed ONLY when policy guarantees are verified.
	if (!policy.policyVerified) {
		violations.push({
			code: "PRIVACY_UNVERIFIED_POLICY",
			detail: `Remote tool "${policy.name}" lacks verified privacy attestation for ${dataClass}.`,
		});
	}
	if (!policy.effectiveEndpoint) {
		violations.push({
			code: "PRIVACY_MISSING_ENDPOINT_IDENTITY",
			detail: `Remote tool "${policy.name}" has no declared effectiveEndpoint.`,
		});
	}
	if (policy.training !== "deny") {
		violations.push({
			code: "PRIVACY_TRAINING_NOT_DENIED",
			detail: `Remote tool "${policy.name}" does not guarantee training="deny" for ${dataClass}.`,
		});
	}
	if (requireZdrForPrivate && policy.retention !== "zero") {
		violations.push({
			code: "PRIVACY_ZDR_REQUIRED",
			detail: `Remote tool "${policy.name}" does not guarantee zero retention (ZDR) for ${dataClass}.`,
		});
	}
	if (dataClass === "D2" && !explicitRemoteAuthorizationForD2) {
		violations.push({
			code: "PRIVACY_D2_REMOTE_UNAUTHORISED",
			detail: `Remote tool "${policy.name}" requires explicit remote authorization for D2 data.`,
		});
	}
	return violations;
}

export class McpSecurityCore {
	private readonly ledger: SecurityTrustLedger;
	private readonly authority: IndependentApprovalAuthority | null;
	private readonly nowFn: () => string;

	constructor(options?: {
		ledger?: SecurityTrustLedger;
		/** Omit in default live mode: live approval stays DISABLED until out-of-band authority exists. */
		approvalAuthority?: IndependentApprovalAuthority | null;
		nowFn?: () => string;
	}) {
		this.ledger = options?.ledger ?? createEmptyTrustLedger();
		this.authority = options?.approvalAuthority ?? null;
		this.nowFn = options?.nowFn ?? (() => new Date().toISOString());
	}

	public getLedger(): SecurityTrustLedger {
		return this.ledger;
	}

	public getEntry(capabilityId: string): TrustLedgerEntry | null {
		return this.ledger.entries[capabilityId] ?? null;
	}

	/**
	 * Asymmetric privilege: ANY caller (including an agent or worker) may tighten
	 * security by quarantining a capability. Quarantining NEVER relaxes controls.
	 */
	public quarantineCapability(params: {
		capabilityId: string;
		actor: string;
		reason: string;
		state?: "pending_quarantine" | "changed_quarantined" | "revoked";
		scanFinding?: OfflineScanFinding | null;
	}): TrustLedgerEntry {
		const prev = this.ledger.entries[params.capabilityId];
		const entry: TrustLedgerEntry = {
			capabilityId: params.capabilityId,
			trustState: params.state ?? "revoked",
			approvedHashSha256: null,
			approvedVersion: null,
			approvedEndpointPolicy: null,
			approvedDeclaredPermissions: null,
			updatedAt: this.nowFn(),
			updatedBy: params.actor,
			reason: params.reason,
			lastScan: params.scanFinding ?? prev?.lastScan ?? null,
		};
		this.ledger.entries[params.capabilityId] = entry;
		return entry;
	}

	/**
	 * Administrative approval gate.
	 * Refuses ALL approvals when:
	 * - caller is an agent/worker (`callerRole !== "operator"`),
	 * - no agent-independent authority is configured OR policy storage is not protected out-of-band,
	 * - the cryptographic proof fails verification or mismatches the live capability hash,
	 * - the offline deterministic scanner flags any `hard` security finding.
	 */
	public approveCapability(params: {
		capability: CapabilityDescriptor;
		peerCapabilities?: readonly CapabilityDescriptor[];
		callerRole: "agent" | "worker" | "operator";
		proof?: OperatorApprovalProof;
		reason?: string;
	}): ApprovalActionResult {
		if (params.callerRole !== "operator") {
			return {
				ok: false,
				code: "APPROVAL_FORBIDDEN_FROM_AGENT",
				reason:
					"Agents and workers cannot approve or unquarantine capabilities. Only an independent operator authority may approve.",
			};
		}

		if (!this.authority || !this.authority.storageProtectedOutOfBand) {
			return {
				ok: false,
				code: "APPROVAL_DISABLED_NO_INDEPENDENT_AUTH",
				reason:
					"Live security approval is disabled: an agent-independent authorization authority and out-of-band protected policy store are not guaranteed yet.",
			};
		}

		if (!params.proof) {
			return {
				ok: false,
				code: "APPROVAL_PROOF_INVALID",
				reason: "Missing signed OperatorApprovalProof.",
			};
		}

		const recomputedHash = computeCapabilityDefinitionHash({
			id: params.capability.id,
			kind: params.capability.kind,
			providerId: params.capability.providerId,
			name: params.capability.name,
			pinnedVersion: params.capability.pinnedVersion,
			description: params.capability.description,
			inputSchema: params.capability.inputSchema,
			outputSchema: params.capability.outputSchema,
			intent: params.capability.intent,
			idempotent: params.capability.idempotent,
			endpointPolicy: params.capability.endpointPolicy,
			declaredPermissions: params.capability.declaredPermissions,
		});

		if (
			params.proof.capabilityId !== params.capability.id ||
			params.proof.definitionHashSha256 !== recomputedHash
		) {
			return {
				ok: false,
				code: "APPROVAL_PROOF_INVALID",
				reason: "Approval proof capabilityId or SHA-256 hash does not match the capability definition.",
			};
		}

		const verified = this.authority.verifyApprovalProof(params.proof);
		if (!verified.valid) {
			return {
				ok: false,
				code: "APPROVAL_PROOF_INVALID",
				reason: verified.reason ?? "Invalid operator approval proof.",
			};
		}

		const scan = scanCapabilityDefinitionOffline(
			params.capability,
			params.peerCapabilities ?? [],
		);
		if (scan.autoQuarantine) {
			this.quarantineCapability({
				capabilityId: params.capability.id,
				actor: "security-core:offline-scanner",
				reason: `Auto-quarantined due to hard finding(s): ${scan.signals.map((s) => s.checkId).join(", ")}`,
				state: "revoked",
				scanFinding: scan,
			});
			return {
				ok: false,
				code: "APPROVAL_BLOCKED_HARD_FINDING",
				reason: `Approval blocked by offline scanner hard finding(s): ${scan.signals.map((s) => s.checkId).join(", ")}.`,
			};
		}

		const entry: TrustLedgerEntry = {
			capabilityId: params.capability.id,
			trustState: "approved",
			approvedHashSha256: recomputedHash,
			approvedVersion: params.capability.pinnedVersion,
			approvedEndpointPolicy: params.capability.endpointPolicy,
			approvedDeclaredPermissions: params.capability.declaredPermissions,
			updatedAt: this.nowFn(),
			updatedBy: `operator:${params.proof.operatorId}`,
			reason: params.reason ?? "Approved by independent operator authority.",
			lastScan: scan,
		};
		this.ledger.entries[params.capability.id] = entry;
		return {
			ok: true,
			code: "APPROVED",
			reason: "Capability definition hash approved (note: does not prove safe runtime behavior).",
			entry,
		};
	}

	/**
	 * Verifies a capability immediately prior to invocation (TOCTOU + scanner +
	 * effective permissions + privacy egress).
	 */
	public verifyCapabilityForInvocation(input: InvocationSecurityInput): InvocationSecurityVerdict {
		const target = input.liveDescriptor ?? input.capability;
		const violations: GateViolation[] = [];

		// 1. Offline deterministic scan of live definition.
		const scan = scanCapabilityDefinitionOffline(target, input.peerCapabilities ?? []);
		if (scan.autoQuarantine) {
			this.quarantineCapability({
				capabilityId: target.id,
				actor: "security-core:invoke-scan",
				reason: `Hard offline security finding(s) at invoke time: ${scan.signals.map((s) => s.checkId).join(", ")}`,
				state: "changed_quarantined",
				scanFinding: scan,
			});
			violations.push({
				code: "SECURITY_MISSING_MANDATORY_CONTROL",
				detail: `Blocked by offline security scanner (${scan.signals.map((s) => s.checkId).join(", ")}).`,
			});
		}

		// 2. Trust ledger & TOCTOU drift check (hash + pinnedVersion + endpointPolicy + permissions).
		const entry = this.ledger.entries[target.id];
		const liveHash = computeCapabilityDefinitionHash({
			id: target.id,
			kind: target.kind,
			providerId: target.providerId,
			name: target.name,
			pinnedVersion: target.pinnedVersion,
			description: target.description,
			inputSchema: target.inputSchema,
			outputSchema: target.outputSchema,
			intent: target.intent,
			idempotent: target.idempotent,
			endpointPolicy: target.endpointPolicy,
			declaredPermissions: target.declaredPermissions,
		});

		let trustState: TrustState = entry?.trustState ?? "pending_quarantine";
		if (!entry || entry.trustState !== "approved") {
			violations.push({
				code: "SECURITY_MISSING_MANDATORY_CONTROL",
				detail: `Capability "${target.id}" is not approved (trustState="${trustState}").`,
			});
		} else {
			const driftedReasons: string[] = [];
			if (entry.approvedHashSha256 !== liveHash) driftedReasons.push("definitionHashSha256");
			if (entry.approvedVersion !== target.pinnedVersion) driftedReasons.push("pinnedVersion");
			if (
				JSON.stringify(entry.approvedEndpointPolicy) !== JSON.stringify(target.endpointPolicy)
			) {
				driftedReasons.push("endpointPolicy");
			}
			if (
				JSON.stringify(entry.approvedDeclaredPermissions) !==
				JSON.stringify(target.declaredPermissions)
			) {
				driftedReasons.push("declaredPermissions");
			}
			if (driftedReasons.length > 0) {
				trustState = "changed_quarantined";
				this.quarantineCapability({
					capabilityId: target.id,
					actor: "security-core:toctou",
					reason: `TOCTOU drift detected between approval and invocation: ${driftedReasons.join(", ")}.`,
					state: "changed_quarantined",
					scanFinding: scan,
				});
				violations.push({
					code: "SECURITY_MISSING_MANDATORY_CONTROL",
					detail: `TOCTOU drift on "${target.id}" (${driftedReasons.join(", ")}); capability moved to changed_quarantined.`,
				});
			}
		}

		// 3. Effective control-plane intent ceiling (caller can NEVER escalate).
		if (compareIntentSeverity(target.intent, input.maxAuthorizedIntent) > 0) {
			violations.push({
				code: "SECURITY_PERMISSION_MISMATCH",
				detail: `Capability "${target.id}" requires intent="${target.intent}", exceeding control-plane maxAuthorizedIntent="${input.maxAuthorizedIntent}".`,
			});
		}

		// 4. Policy-based privacy & egress gate (applies to R0/local and remote tools alike).
		violations.push(
			...evaluateEndpointPrivacy(
				target.endpointPolicy,
				input.effectiveDataClass,
				input.requireZdrForPrivate,
				Boolean(input.explicitRemoteAuthorizationForD2),
			),
		);

		return {
			allowed: violations.length === 0,
			trustState,
			violations,
			securityFindings: scan,
			runtimeBehaviorNotProvenByHash: true,
			declaredPermissions: target.declaredPermissions,
			enforcedPermissions: target.enforced,
		};
	}
}
