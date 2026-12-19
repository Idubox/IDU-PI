/**
 * Context profiles: one entry per harness, provider and model. The rules in
 * `context-assessment.ts` hold no figure of any model. A value that nobody
 * observed is null.
 */
import {
	PODA_ANNOUNCED_CONTEXT_WINDOW_TOKENS,
	PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS,
	PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS,
	PODA_PI_DEFAULT_KEEP_RECENT_TOKENS,
} from "../p07-5-context-compaction-contract.js";

export interface PodaContextProfile {
	readonly schemaVersion: 1;
	readonly id: string;
	readonly harness: string;
	readonly harnessVersion: string;
	readonly provider: string;
	readonly model: string;
	readonly advertisedContextTokens: number | null;
	readonly configuredContextTokens: number;
	/** Largest context that this endpoint has really answered. */
	readonly observedContextTokens: number | null;
	readonly maxOutputTokensPerRequest: number;
	/** The broker admits one token per byte of the request. Bytes per real token, rounded up. */
	readonly admissionTokensPerContextToken: number;
	readonly compaction: {
		/** `automatic_only`: the harness compacts by itself and cannot be asked to. */
		readonly control: "on_request" | "automatic_only" | "none";
		readonly reserveTokens: number;
		readonly keepRecentTokens: number;
		readonly summaryOutputTokens: number | null;
		readonly evidence: string;
	};
	readonly effortsAvailable: readonly string[];
	/** Share of the cost that another option must save before it is worth its risk. */
	readonly minSavingPct: number;
	readonly provenance: string;
}

const PI_COMPACTION = {
	control: "automatic_only",
	reserveTokens: PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS,
	keepRecentTokens: PODA_PI_DEFAULT_KEEP_RECENT_TOKENS,
	// A summary is one model call without cache; its size was never observed here.
	summaryOutputTokens: null,
	evidence:
		"Pi 1.10.0 docs/compaction.md and docs/rpc-commands.md: `compact` exists in --mode rpc, and PODA runs `-p --mode json`, where it is automatic only",
} as const;

export const PODA_CONTEXT_PROFILES: readonly PodaContextProfile[] = Object.freeze([
	{
		schemaVersion: 1,
		id: "pi/commandcode/deepseek-v4.1-flash",
		harness: "pi",
		harnessVersion: "1.10.0",
		provider: "commandcode",
		model: "deepseek/deepseek-v4.1-flash",
		advertisedContextTokens: PODA_ANNOUNCED_CONTEXT_WINDOW_TOKENS,
		configuredContextTokens: PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS,
		observedContextTokens: 12_892,
		maxOutputTokensPerRequest: 8192,
		admissionTokensPerContextToken: 4.15,
		compaction: PI_COMPACTION,
		effortsAvailable: ["off"],
		minSavingPct: 25,
		provenance:
			"bytes per token (3.66 to 4.15) and largest context from the 31 completed requests of R3 to R6; window and output from the mission models.json; only effort off was verified with the real endpoint (Probe 002); minSavingPct is an initial engineering value",
	},
	{
		schemaVersion: 1,
		id: "pi/poda-fake-upstream/poda-fake-chat",
		harness: "pi",
		harnessVersion: "1.10.0",
		provider: "poda-fake-upstream",
		model: "poda-fake-chat",
		advertisedContextTokens: null,
		configuredContextTokens: PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS,
		observedContextTokens: null,
		maxOutputTokensPerRequest: 8192,
		admissionTokensPerContextToken: 4.15,
		compaction: PI_COMPACTION,
		effortsAvailable: ["off"],
		minSavingPct: 25,
		provenance: "simulated provider of the offline tests",
	},
]);

export function findPodaContextProfile(target: {
	readonly harness: string;
	readonly provider: string;
	readonly model: string;
}): PodaContextProfile | null {
	return (
		PODA_CONTEXT_PROFILES.find(
			(profile) =>
				profile.harness === target.harness && profile.provider === target.provider && profile.model === target.model,
		) ?? null
	);
}
