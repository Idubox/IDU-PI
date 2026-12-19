/**
 * Data tiers: which models may see a task's data.
 *
 * - `critico`: paid models only.
 * - `normal`: paid models plus free ones whose provider does not train on the data.
 * - `libre`: any model, including free ones that keep or train on what they see.
 *
 * The caller may always go up. Going below the floor is refused in code, so the
 * rule does not depend on the orchestrator reading its instructions correctly.
 * This module knows nothing about fleets; `tier-routing.ts` joins the two.
 */
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { getIduConfigPath, readSettingsFile } from "./config-defaults.js";
import { lookupModelPrice } from "./optimizer/plan-economics.js";
import { canonicalHarnessName } from "./session-policy.js";
import type { DataTier, IduProfile, VerifiedModelRoute } from "./types.js";

export const DATA_TIERS: readonly DataTier[] = ["libre", "normal", "critico"];

export function isDataTier(value: unknown): value is DataTier {
	return typeof value === "string" && (DATA_TIERS as readonly string[]).includes(value);
}

export function isBelowTier(tier: DataTier, floor: DataTier): boolean {
	return DATA_TIERS.indexOf(tier) < DATA_TIERS.indexOf(floor);
}

export function higherTier(a: DataTier | undefined, b: DataTier): DataTier {
	return a !== undefined && isBelowTier(b, a) ? a : b;
}

/** `open`: the provider may train on the data. `unverified`: no known price, so nothing proves it is paid. */
export type ModelDataPolicy = "paid" | "free-private" | "open" | "unverified";

/**
 * Free models whose provider does not train on prompts or completions, keyed by
 * the exact route: the same model through another gateway has other terms.
 * Source: https://opencode.ai/docs/go and https://opencode.ai/docs/zen (read 2026-12-10).
 */
const PRIVATE_FREE_MODELS = new Set([
	"opencode/deepseek-v4.1-flash-free", // zero retention
	"opencode/hy4-flash-free", // zero retention
	"opencode/muse-ember-1.1-free", // no training, 30-day retention
	"opencode-go/muse-ember-1.1-free", // no training, 30-day retention
]);

/**
 * Owner-verified policy for an exact route absent from public catalogs.
 * Read from ~/.idu/config.json, never from a fleet file: a delegation worker
 * can edit fleet slots but the data-policy floor must not be one of them.
 * Wildcards, blank sources and missing dates are refused so a typo cannot
 * silently widen the gate.
 */
/** A real calendar day (YYYY-MM-DD, optionally with a UTC time), not in the future: "never" or "?" is not a date. */
function isVerificationDate(value: unknown): boolean {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/.test(value)) return false;
	const ms = Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value);
	return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value.slice(0, 10) && ms <= Date.now();
}

function ownerVerifiedPolicy(route: string): Exclude<ModelDataPolicy, "open" | "unverified"> | null {
	const path = getIduConfigPath();
	if (!existsSync(path)) return null;
	let entries: unknown;
	try {
		entries = (readSettingsFile(path) as { verifiedModelRoutes?: unknown }).verifiedModelRoutes;
	} catch {
		return null;
	}
	if (!Array.isArray(entries)) return null;
	for (const entry of entries as VerifiedModelRoute[]) {
		if (!entry || typeof entry !== "object") continue;
		if (entry.route !== route) continue;
		if (entry.policy !== "paid" && entry.policy !== "free-private") continue;
		if (typeof entry.source !== "string" || entry.source.trim().length === 0) continue;
		if (!isVerificationDate(entry.verifiedAt)) continue;
		return entry.policy;
	}
	return null;
}

/** Free by name, or cheap in exchange for training rights ("contributor"). */
const OPEN_NAME_RE = /(?:^|[/:_-])(?:free|contributor|stealth|big-pickle)(?=$|[/:_-])/;
/** CLIs that only run on the account's own paid plan. */
const PAID_PLAN_HARNESSES = new Set(["claude", "codex", "antigravity"]);

function modelRoute(profile: Pick<IduProfile, "provider" | "model">): string {
	const model = (profile.model ?? "").trim().toLowerCase().replace(/\s*#[^#]*$/, "").replace(/^custom_provider:/, "");
	const provider = profile.provider?.trim().toLowerCase();
	return provider && model && !model.startsWith(`${provider}/`) ? `${provider}/${model}` : model;
}

export function classifyModelDataPolicy(profile: Pick<IduProfile, "harness" | "provider" | "model">): ModelDataPolicy {
	const route = modelRoute(profile);
	const onPaidPlan = PAID_PLAN_HARNESSES.has(canonicalHarnessName(profile.harness));
	if (!route) return onPaidPlan ? "paid" : "unverified";
	if (PRIVATE_FREE_MODELS.has(route)) return "free-private";
	const verified = ownerVerifiedPolicy(route);
	if (verified) return verified;
	if (OPEN_NAME_RE.test(route)) return "open";
	if (onPaidPlan) return "paid";
	const gateway = route.slice(0, Math.max(0, route.indexOf("/")));
	// Command Code names models without its own prefix; its catalog holds their price.
	const ownCatalog = canonicalHarnessName(profile.harness) === "commandcode" && !/^command-?code$/.test(gateway);
	// An old catalog still tells paid from free; only the exact amount goes stale.
	const price = lookupModelPrice(ownCatalog ? `commandcode/${route}` : route, { allowStale: true });
	if (!price) return "unverified";
	// Subscription plans are listed at 0 because the plan is what costs money.
	const free = price.inputPer1M === 0 && price.outputPer1M === 0 && !/plan/.test(gateway);
	return free ? "open" : "paid";
}

export function isPolicyAllowed(policy: ModelDataPolicy, tier: DataTier): boolean {
	if (tier === "libre") return true;
	return policy === "paid" || (tier === "normal" && policy === "free-private");
}

const POLICY_LABEL: Record<ModelDataPolicy, string> = {
	paid: "de pago",
	"free-private": "gratis, no entrena con tus datos",
	open: "puede guardar tus datos o entrenar con ellos",
	unverified: "sin política de datos verificada",
};

/** Why a tier refuses this profile's model, or null when the tier allows it. */
export function tierModelRefusal(profile: IduProfile, tier: DataTier): string | null {
	const policy = classifyModelDataPolicy(profile);
	if (isPolicyAllowed(policy, tier)) return null;
	return `el modelo "${profile.model ?? `por defecto de ${profile.harness}`}" (${POLICY_LABEL[policy]}) no está permitido en el nivel "${tier}"`;
}

/**
 * Topics that make a task critical, matched on accent-free lowercase text. A
 * false positive only costs a paid model; a miss exposes data, so when a word is
 * ambiguous it stays in unless it is everyday vocabulary here ("token", "checkout").
 */
const CRITICAL_TEXT_RE = new RegExp(
	[
		String.raw`\b(?:credencial(?:es)?|credentials?|secretos?|secrets?|contrasenas?|passwords?|passphrases?)\b`,
		String.raw`\b(?:api|private|secret|access|ssh|encryption|service)[ _-]?keys?\b`,
		String.raw`(?<!\b(?:palabra|punto|idea|concepto|aspecto|dato|momento|factor|pieza)(?:e?s)? )\bclaves?\b`,
		String.raw`\bllaves? (?:de (?:api|acceso|cifrado)|privadas?|secretas?|api|ssh)\b`,
		String.raw`\b(?:access|auth|bearer|refresh|session)[ _-]tokens?\b|\btokens? de (?:acceso|sesion)\b`,
		String.raw`(?:^|[\s"'\x60(/\\])\.env\b|\bid_rsa\b|\bkeystore\b|\bseed phrase\b`,
		String.raw`\b(?:log-?in|sign-?in|oauth2?|jwt|sso|2fa|mfa)\b|\bautentica\w*|\bauthenti\w*|\bauthoriz\w*|\bautoriza\w*|\binici(?:ar?|os?) (?:de )?sesion\b`,
		String.raw`\b(?:pagos?|cobros?|payments?|billing|facturacion|stripe|paypal|mercado ?pago|webpay|credit cards?)\b|\btarjetas? de (?:credito|debito)\b`,
		String.raw`\b(?:datos|informacion) (?:del? (?:los |mis |las |un |una |cada )?(?:clientes?|usuarios?|pacientes?)|personal(?:es)?|medic[oa]s?|bancari[oa]s?|sensibles?|confidencial(?:es)?)\b`,
		String.raw`\b(?:customer|user|personal|patient|sensitive|confidential) (?:data|information|records)\b|\bpii\b|\bgdpr\b`,
		String.raw`\b(?:(?:ciber)?seguridad|(?:cyber)?security|vulnerab\w*|exploit\w*|pentest\w*|hacke\w*|hacking|malware|ransomware)\b`,
	].join("|"),
);
const CRITICAL_FILE_RE = /^(?:\.env(?:\..+)?|.*\.(?:pem|key|pfx|p12|jks|kdbx)|id_(?:rsa|dsa|ecdsa|ed25519)|.*(?:credential|secret|password).*|\.netrc|\.npmrc)$/;

export interface DataFloor {
	tier: DataTier;
	reason: string;
}

/**
 * The lowest tier a task may run in. Every delegation reads the user's project
 * or machine, so the floor is `normal`; `libre` needs an isolated container,
 * which idu-pi does not have yet.
 */
export function detectDataFloor(input: { task: string; contextFiles?: string[]; sessionTier?: DataTier }): DataFloor {
	const text = input.task.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
	const word = CRITICAL_TEXT_RE.exec(text)?.[0].trim();
	if (word) return { tier: "critico", reason: `la tarea menciona "${word}"` };
	const file = input.contextFiles?.map((f) => basename(f.replace(/\\/g, "/"))).find((f) => CRITICAL_FILE_RE.test(f.toLowerCase()));
	if (file) return { tier: "critico", reason: `el archivo "${file}" puede contener claves` };
	if (input.sessionTier === "critico") return { tier: "critico", reason: "la sesión que se retoma ya era crítica" };
	return { tier: "normal", reason: "usa tu proyecto o tu computador" };
}
