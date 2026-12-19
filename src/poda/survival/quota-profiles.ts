/**
 * Quota profiles, one per account. A new plan is a new entry here: the rules in
 * `quota-state.ts` hold no figure of any provider.
 */
import type { PodaQuotaProfile } from "./quota-state.js";

const IDU_PI_REMAINING = "src/types.ts QuotaWindow.remainingPercent: 0-100 remaining";

/** Readings of `src/quota.ts`. The payload of CommandCode has no monthly window. */
export const PODA_COMMANDCODE_QUOTA_PROFILE: PodaQuotaProfile = Object.freeze<PodaQuotaProfile>({
	schemaVersion: 1,
	id: "commandcode-plan/idu-pi-readings",
	provider: "commandcode",
	accountKey: "commandcode:plan",
	windows: [
		{ id: "5h", kind: "unknown", percentMeaning: "remaining", meaningEvidence: IDU_PI_REMAINING, reservePct: 20 },
		{ id: "week", kind: "unknown", percentMeaning: "remaining", meaningEvidence: IDU_PI_REMAINING, reservePct: 25 },
	],
	maxAgeSeconds: 600,
	unknownPolicy: "refuse",
	requiredWindows: ["5h", "week"],
});

/**
 * The panel text the operator pasted ("5-Hour Limit: 45%", "Monthly Limit: 57%
 * Renews Dec 19, 10:29 AM"). Those labels are not in the installed CLI 1.96.3,
 * whose own /usage screen says "% used", so their meaning is not verified and
 * no figure of this panel can admit work.
 */
export const PODA_COMMANDCODE_PANEL_QUOTA_PROFILE: PodaQuotaProfile = Object.freeze<PodaQuotaProfile>({
	...PODA_COMMANDCODE_QUOTA_PROFILE,
	id: "commandcode-plan/panel-text",
	windows: ["5h", "week", "month"].map((id) => ({
		id,
		kind: "unknown" as const,
		percentMeaning: "unknown" as const,
		meaningEvidence: "not verified: the labels of the panel are not in command-code 1.96.3",
		reservePct: 20,
	})),
	requiredWindows: ["5h", "week", "month"],
});

/**
 * IDU-PI does not read the quota of OpenCode Go. The provider does answer percentages at
 * an undocumented address that CC Switch uses, so a reader is possible with authorization.
 * Until then its limits are learned from the first refusal.
 */
export const PODA_OPENCODE_GO_QUOTA_PROFILE: PodaQuotaProfile = Object.freeze<PodaQuotaProfile>({
	schemaVersion: 1,
	id: "opencode-go/no-reading",
	provider: "opencode-go",
	accountKey: "opencode-go:default",
	windows: [
		{ id: "plan", kind: "unknown", percentMeaning: "unknown", meaningEvidence: "src/quota.ts has no source for opencode", reservePct: 20 },
	],
	maxAgeSeconds: 600,
	unknownPolicy: "last_resort",
	requiredWindows: ["plan"],
});
