import { canonicalHarnessName } from "./session-policy.js";
import { classifyModelDataPolicy, isPolicyAllowed } from "./data-tiers.js";
import { extractRoleRank, inferProfileRole } from "./fleets.js";
import { QUOTA_CACHE_TTL_MS, readHarnessQuota } from "./quota.js";
import { evaluateRemediationsForDispatch, loadRemediations, quarantineStands, resolveAccountKey } from "./remediations.js";
import type { DataTier, IduProfile, QuotaSnapshot } from "./types.js";

/** Runs on a nearly empty plan died halfway, so below this another account goes first. */
export const LOW_QUOTA_PERCENT = 5;

export interface SlotProblem {
	reason: string;
	/** False when the account still works but is about to run out. */
	blocks: boolean;
}

/** What an account's last reading says against using it, or null. */
export function quotaProblem(profile: IduProfile, snapshot: QuotaSnapshot | null, nowMs: number): SlotProblem | null {
	if (!snapshot) return null;
	const meters = Object.values(snapshot.meters);
	const meterId = resolveAccountKey(profile).split(":")[1];
	const meter = snapshot.meters[meterId] ?? (meters.length === 1 ? meters[0] : undefined);
	// The reading may come from a damaged file: whatever is not a number is unknown.
	const windows = meter?.windows && typeof meter.windows === "object" ? Object.entries(meter.windows) : [];
	const age = nowMs - Date.parse(snapshot.capturedAt);
	let worst: { label: string; left: number; resetsAt: string | null } | null = null;
	for (const [label, window] of windows) {
		const left: unknown = window?.remainingPercent;
		if (typeof left !== "number" || !Number.isFinite(left)) continue;
		// What is left only goes down until the reset, so an old low reading still holds.
		const holds = window.resetsAt ? Date.parse(window.resetsAt) > nowMs : age < QUOTA_CACHE_TTL_MS;
		if (!holds || left > LOW_QUOTA_PERCENT) continue;
		if (!worst || left < worst.left) worst = { label, left, resetsAt: window.resetsAt };
	}
	if (!worst) return null;
	const reset = worst.resetsAt ? `, se renueva ${worst.resetsAt}` : "";
	return { reason: `a ${snapshot.harness} (${meter!.label}) le queda ${worst.left}% de cuota en "${worst.label}"${reset}`, blocks: worst.left <= 0 };
}

/** The CLI whose quota reading meters this profile's account, or null when none reports it. */
export function quotaSource(profile: IduProfile): string | null {
	const harness = canonicalHarnessName(profile.harness);
	if (resolveAccountKey(profile) === "commandcode:plan") return "commandcode";
	return ["claude", "codex", "antigravity"].includes(harness) ? harness : null;
}

/** The quota reading that meters this profile's account, or null when no CLI reports it. */
export async function accountQuota(profile: IduProfile): Promise<QuotaSnapshot | null> {
	const source = quotaSource(profile);
	return source ? readHarnessQuota(source) : null;
}

/** The user set this agent aside; known without asking anybody. */
export function pauseProblem(profile: IduProfile): SlotProblem | null {
	return typeof profile.paused === "string" && profile.paused.trim() ? { reason: `en pausa: ${profile.paused.trim()}`, blocks: true } : null;
}

/** Why a slot should not take a run now: its account is blocked, its CLI is quarantined or its quota is gone. */
export async function slotProblem(
	profileName: string,
	profile: IduProfile,
	cliVersion: () => string | undefined,
	readQuota: (profile: IduProfile) => Promise<QuotaSnapshot | null> = accountQuota,
): Promise<SlotProblem | null> {
	const paused = pauseProblem(profile);
	if (paused) return paused;
	// Asking a CLI for its version starts it, so only when one of its versions is quarantined.
	const harness = profile.harness.trim().toLowerCase();
	const quarantined = Object.values(loadRemediations().doc.versionQuarantines).some((q) => q.harness === harness && quarantineStands(q));
	const version = quarantined ? cliVersion() : undefined;
	const blocked = evaluateRemediationsForDispatch({ profileName, profile, cliVersion: version, baseTimeoutMs: 0 }).blockedBy;
	if (blocked) {
		const model = blocked.kind === "account_breaker" ? /^(.*)\|model:(.*)$/.exec(blocked.accountKey) : null;
		const what = model ? `el modelo ${model[2]} de ${model[1]}` : blocked.kind === "account_breaker" ? `la cuenta ${blocked.accountKey}` : `${blocked.harness}@${blocked.cliVersion}`;
		return { reason: `${what} está ${model ? "bloqueado" : "bloqueada"} hasta ${blocked.expiresAt} (${blocked.reason})`, blocks: true };
	}
	return quotaProblem(profile, await readQuota(profile), Date.now());
}

export interface SlotChoice {
	profileName: string;
	profile: IduProfile;
	/** Set when the run moved to another slot: from, to and why. */
	fallback?: string;
	/** Set when the slot cannot take the run and nobody else can. */
	refusal?: string;
}

/**
 * Keeps the requested slot while its account can work. Otherwise picks the next
 * slot of the same role that may see the same data and do the same things.
 */
export async function chooseAvailableSlot(request: {
	profiles: Record<string, IduProfile>;
	profileName: string;
	tier?: DataTier;
	problemOf: (name: string, profile: IduProfile) => Promise<SlotProblem | null>;
	/** Slots that can do everything the run needs go first, such as a CLI that takes the servers it carries. */
	prefer?: (profile: IduProfile) => boolean;
}): Promise<SlotChoice> {
	const { profiles, profileName, tier, problemOf, prefer } = request;
	const profile = profiles[profileName];
	const problem = await problemOf(profileName, profile);
	if (!problem) return { profileName, profile };

	// One slot that cannot be read or checked is skipped; the others still count.
	const usable = (test: () => boolean): boolean => {
		try {
			return test();
		} catch {
			return false;
		}
	};
	const role = inferProfileRole(profileName, profile);
	const policy = classifyModelDataPolicy(profile);
	const mutates = (p: IduProfile): boolean => p.permissions === "workspace";
	const candidates = Object.entries(profiles)
		.filter(([name, other]) =>
			usable(() => {
				const otherPolicy = classifyModelDataPolicy(other);
				return (
					name !== profileName &&
					role !== "Otros" &&
					inferProfileRole(name, other) === role &&
					mutates(other) === mutates(profile) &&
					// Paid work never ends on a free model, whatever the tier allows.
					(otherPolicy === "paid" || otherPolicy === policy) &&
					(!tier || isPolicyAllowed(otherPolicy, tier)) &&
					// That plan is usually the orchestrator's own.
					canonicalHarnessName(other.harness) !== "claude"
				);
			}),
		)
		.sort((a, b) => extractRoleRank(a[1].description, a[0]) - extractRoleRank(b[1].description, b[0]))
		// Stable: within each group the order of the role stays.
		.sort((a, b) => (prefer ? Number(usable(() => prefer(b[1]))) - Number(usable(() => prefer(a[1]))) : 0));

	let low: [string, IduProfile] | undefined;
	for (const [name, other] of candidates) {
		const theirs = await problemOf(name, other).catch(() => undefined);
		if (theirs === undefined) continue;
		if (!theirs) return { profileName: name, profile: other, fallback: `${profileName} → ${name}: ${problem.reason}` };
		if (!theirs.blocks) low ??= [name, other];
	}
	if (!problem.blocks) return { profileName, profile };
	if (low) return { profileName: low[0], profile: low[1], fallback: `${profileName} → ${low[0]}: ${problem.reason}` };
	return {
		profileName,
		profile,
		refusal: `Sin agente disponible: ${problem.reason}, y ningún otro agente de ${role} con el mismo nivel de datos puede tomar la tarea. Para usar "${profileName}" de todos modos: --no-rules (o IDU_NO_RULES=1).`,
	};
}
