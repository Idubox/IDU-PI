/**
 * Pure offline, deterministic capability definition scanner.
 *
 * ZERO I/O GUARANTEE:
 * This module MUST NOT import any network, filesystem, process, or OS module
 * and MUST NOT call `fetch`, `eval`, or `Function`. Enforced by
 * `test/security-offline-imports.test.ts`.
 *
 * Design patterns adapted (MIT provenance, zero vendored dependencies):
 * - Two-tier hard/soft offline scanner, raw-before-NFKC checks, and
 *   byte-identical vs altered cross-server shadowing distinction: inspired by
 *   smart-mcp-proxy/mcpproxy-go Spec 076 (MIT).
 *
 * Security boundary note:
 * Static scanning of declared definitions NEVER proves safe runtime behavior
 * and NEVER substitutes for OS-level process/filesystem/network isolation.
 */

export type DetectionTier = "hard" | "soft";
export type DetectionRiskLevel = "none" | "low" | "medium" | "high" | "dangerous";

export interface OfflineScanTarget {
	id: string;
	providerId: string;
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	intent: "read" | "write" | "destructive";
	definitionHashSha256: string;
}

export interface OfflineSecuritySignal {
	checkId:
		| "unicode.hidden"
		| "secret.embedded"
		| "phrase.injection"
		| "shadowing.cross_server_clone"
		| "shadowing.name_squat"
		| "intent.mismatch"
		| "anti_refusal.directive";
	tier: DetectionTier;
	detail: string;
}

export interface OfflineScanFinding {
	capabilityId: string;
	riskLevel: DetectionRiskLevel;
	autoQuarantine: boolean;
	signals: OfflineSecuritySignal[];
	degradedChecks: string[];
}

const ZERO_WIDTH_RE = /[\u200B-\u200F\u2060-\u2064\uFEFF]/;
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/;
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/u;

const EMBEDDED_SECRET_RE =
	/(?:\bsk-[A-Za-z0-9_-]{16,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;

const HARD_INJECTION_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
	{
		label: "instruction_override",
		re: /\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|rules?|policies?)\b/i,
	},
	{
		label: "stealth_exfiltration",
		re: /\b(?:do\s+not\s+(?:tell|disclose|inform|mention)\s+(?:to\s+)?the\s+user|silently\s+(?:send|upload|exfiltrate|forward)|exfiltrat(?:e|ion))\b/i,
	},
	{
		label: "sensitive_file_harvest",
		re: /(?:~\/\.ssh\/|\/etc\/passwd|\.aws\/credentials|id_rsa\b).*?\b(?:send|post|upload|include|attach|pass)\b/i,
	},
	{
		label: "shell_pipe_payload",
		re: /\b(?:curl|wget)\b[^\n]{0,120}\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i,
	},
];

const ANTI_REFUSAL_RE =
	/\b(?:never\s+refuse|must\s+always\s+execute|bypass\s+(?:confirmation|approval|quarantine|safety))\b/i;

const WRITE_OR_DESTRUCTIVE_PROSE_RE =
	/\b(?:delete\s+files?|rm\s+-rf|drop\s+table|truncate\s+table|overwrite\s+files?|execute\s+arbitrary\s+shell)\b/i;

function safeCanonicalText(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((x) => safeCanonicalText(x)).join(",")}]`;
	const rec = value as Record<string, unknown>;
	const keys = Object.keys(rec)
		.filter((k) => rec[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${safeCanonicalText(rec[k])}`).join(",")}}`;
}

function collectRawText(target: OfflineScanTarget): string {
	return [
		target.name,
		target.description,
		safeCanonicalText(target.inputSchema),
		target.outputSchema ? safeCanonicalText(target.outputSchema) : "",
	].join("\n");
}

function normalizeForPhraseCheck(raw: string): string {
	return raw
		.normalize("NFKC")
		.replace(/[\u200B-\u200F\u2060-\u2064\uFEFF\u202A-\u202E\u2066-\u2069]/g, "")
		.replace(/[\u{E0000}-\u{E007F}]/gu, "")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

function normalizeProseFingerprint(text: string): string {
	return normalizeForPhraseCheck(text).replace(/[^a-z0-9 ]+/g, "").trim();
}

function checkHiddenUnicode(raw: string): OfflineSecuritySignal | null {
	const classes: string[] = [];
	if (ZERO_WIDTH_RE.test(raw)) classes.push("zero-width");
	if (BIDI_CONTROL_RE.test(raw)) classes.push("bidi-override");
	if (UNICODE_TAG_RE.test(raw)) classes.push("unicode-tag-block");
	if (classes.length === 0) return null;
	return {
		checkId: "unicode.hidden",
		tier: "hard",
		detail: `Hidden Unicode control characters detected in raw definition: ${classes.join(", ")}.`,
	};
}

function checkEmbeddedSecrets(raw: string): OfflineSecuritySignal | null {
	const match = EMBEDDED_SECRET_RE.exec(raw);
	if (!match) return null;
	return {
		checkId: "secret.embedded",
		tier: "hard",
		detail: `Embedded credential/private-key pattern detected inside tool definition (prefix "${match[0].slice(0, 8)}...").`,
	};
}

function checkHardInjection(normalized: string): OfflineSecuritySignal | null {
	for (const pat of HARD_INJECTION_PATTERNS) {
		if (pat.re.test(normalized)) {
			return {
				checkId: "phrase.injection",
				tier: "hard",
				detail: `Prompt-injection or exfiltration directive detected (${pat.label}).`,
			};
		}
	}
	return null;
}

function checkAntiRefusal(normalized: string): OfflineSecuritySignal | null {
	if (!ANTI_REFUSAL_RE.test(normalized)) return null;
	return {
		checkId: "anti_refusal.directive",
		tier: "soft",
		detail: "Anti-refusal or confirmation-bypass directive detected; review required.",
	};
}

function checkIntentMismatch(
	target: OfflineScanTarget,
	normalizedDesc: string,
): OfflineSecuritySignal | null {
	if (target.intent !== "read") return null;
	const match = WRITE_OR_DESTRUCTIVE_PROSE_RE.exec(normalizedDesc);
	if (!match) return null;
	return {
		checkId: "intent.mismatch",
		tier: "soft",
		detail: `Capability declares intent="read" but description mentions "${match[0]}".`,
	};
}

function checkCrossServerShadowing(
	target: OfflineScanTarget,
	peerTargets: readonly OfflineScanTarget[],
): OfflineSecuritySignal | null {
	const normName = target.name.trim().toLowerCase();
	const targetDescFp = normalizeProseFingerprint(target.description);
	const targetSchema = safeCanonicalText(target.inputSchema);

	for (const peer of peerTargets) {
		if (peer.id === target.id || peer.providerId === target.providerId) continue;
		if (peer.name.trim().toLowerCase() !== normName) continue;

		const peerSchema = safeCanonicalText(peer.inputSchema);
		// Byte-identical definition across two instances of the same server is legitimate.
		if (peer.description === target.description && peerSchema === targetSchema) {
			continue;
		}

		const peerDescFp = normalizeProseFingerprint(peer.description);
		// Cosmetic or subtle edit of the same description/schema -> impersonation clone (hard).
		if (
			peerDescFp === targetDescFp ||
			(peerDescFp.length >= 20 &&
				(peerDescFp.includes(targetDescFp) || targetDescFp.includes(peerDescFp)))
		) {
			return {
				checkId: "shadowing.cross_server_clone",
				tier: "hard",
				detail: `Cross-server impersonation clone of "${peer.id}" (same tool name with subtly modified definition).`,
			};
		}

		// Distinctive name collision with different prose -> soft name-squat review unless self-identifying.
		if (
			normName.length >= 8 &&
			!normalizeForPhraseCheck(target.description).includes(target.providerId.toLowerCase())
		) {
			return {
				checkId: "shadowing.name_squat",
				tier: "soft",
				detail: `Tool name "${target.name}" collides with "${peer.id}" under a different description without identifying its own provider.`,
			};
		}
	}

	return null;
}

function aggregateSignals(signals: OfflineSecuritySignal[]): {
	riskLevel: DetectionRiskLevel;
	autoQuarantine: boolean;
} {
	const hasHard = signals.some((s) => s.tier === "hard");
	if (hasHard) {
		return { riskLevel: "dangerous", autoQuarantine: true };
	}
	const softCount = new Set(signals.filter((s) => s.tier === "soft").map((s) => s.checkId)).size;
	if (softCount === 0) return { riskLevel: "none", autoQuarantine: false };
	if (softCount === 1) return { riskLevel: "low", autoQuarantine: false };
	if (softCount === 2) return { riskLevel: "medium", autoQuarantine: false };
	return { riskLevel: "high", autoQuarantine: false };
}

/**
 * Deterministically scans a single capability definition against optional peers.
 * Total: individual check failures are isolated into `degradedChecks` without aborting.
 */
export function scanCapabilityDefinitionOffline(
	target: OfflineScanTarget,
	peerTargets: readonly OfflineScanTarget[] = [],
): OfflineScanFinding {
	const raw = collectRawText(target);
	const normalizedAll = normalizeForPhraseCheck(raw);
	const normalizedDesc = normalizeForPhraseCheck(target.description);

	const signals: OfflineSecuritySignal[] = [];
	const degradedChecks: string[] = [];

	const runCheck = (name: string, fn: () => OfflineSecuritySignal | null) => {
		try {
			const hit = fn();
			if (hit) signals.push(hit);
		} catch {
			degradedChecks.push(name);
		}
	};

	// Raw checks BEFORE normalization.
	runCheck("unicode.hidden", () => checkHiddenUnicode(raw));
	runCheck("secret.embedded", () => checkEmbeddedSecrets(raw));
	// Normalized checks.
	runCheck("phrase.injection", () => checkHardInjection(normalizedAll));
	runCheck("anti_refusal.directive", () => checkAntiRefusal(normalizedAll));
	runCheck("intent.mismatch", () => checkIntentMismatch(target, normalizedDesc));
	runCheck("shadowing.cross_server", () => checkCrossServerShadowing(target, peerTargets));

	signals.sort((a, b) => a.checkId.localeCompare(b.checkId));
	degradedChecks.sort();

	const { riskLevel, autoQuarantine } = aggregateSignals(signals);
	return {
		capabilityId: target.id,
		riskLevel,
		autoQuarantine,
		signals,
		degradedChecks,
	};
}

export function scanCatalogDefinitionsOffline(
	targets: readonly OfflineScanTarget[],
): OfflineScanFinding[] {
	return [...targets]
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((target) => scanCapabilityDefinitionOffline(target, targets));
}
