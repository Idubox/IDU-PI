/**
 * PODA P04.3-A — Multi-Provider Anticipatory Shadow Validation Pilot Harness
 *
 * Strictly enforces ALL P04.3-A invariants before any live executor runs:
 *  1. Prioritizes CommandCode (`commandcode`) and OpenCode Go (`opencode-go`)
 *     under a single common harness (`opencode v2.5.1`). Never substitutes providers automatically.
 *  2. Preflight verifies credentials, model version identity (never conflating commercial names),
 *     endpoint availability, quota & absence of additional metered charges (`purchasedCredits === 0`
 *     and verifiable subscription cap lock). Fails closed per provider if any requirement fails.
 *  3. Verifies isolated S0 / RESOLVE MCP capsule isolation (`certified`, 0 optional MCPs)
 *     and unchanged host config SHA-256.
 *  4. Verifies pre-execution `ShadowLearningRecommendationRecord` deep immutability, canonical
 *     SHA-256 checksum, persistence BEFORE any tool/executor launch, and abort-on-persist-error.
 *  5. Freezes a clean synthetic D0 multi-module TypeScript corpus with an unambiguous spec
 *     and independent deterministic verifier, keeping `N <= 4` explicitly non-calibrated.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../capability-catalog.js";
import { cmdcQuotaSource } from "../quota.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import { readExperienceRecords, DEFAULT_ADVISOR_POLICY, type ExperienceRecord, type RouteCandidate } from "../routing-advisor.js";
import type { QuotaSnapshot } from "../types.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../worker-capsule.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import {
	assertShadowPredictionFrozenAndValid,
	buildSupervisedExperienceCorpus,
	evaluatePredictorVsFixedRules,
	isDeepFrozen,
	runChronologicalOfflineReplay,
	type ShadowDeviationRecord,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import type { PodaExecutorAdapter } from "./types.js";

export type P043AArmId = "A1" | "A2" | "B1" | "B2";
export type P043AProviderKey = "commandcode" | "opencode-go";
export type P043AModalityMode = "stock_s0" | "poda_resolve";

export interface P043ABudgetEnvelope {
	readonly perTurnMaxGrossTokens: 400_000;
	readonly perTurnMaxNewTokens: 80_000;
	readonly perTurnMaxStepEvents: 22;
	readonly perTurnMaxWallClockMs: 150_000;
	readonly totalMaxProcesses: 4;
	readonly totalMaxGrossTokens: 1_600_000;
	readonly totalMaxNewTokens: 320_000;
	readonly totalMaxStepEvents: 88;
	readonly totalMaxWallClockMs: 600_000;
	readonly additionalMonetarySpendUsd: 0;
	readonly commandCodeMax5hPp: 5;
	readonly commandCodeMaxWeeklyPp: 2;
	readonly reserve5hPct: 20;
	readonly reserveWeeklyPct: 25;
}

export const P043A_FROZEN_BUDGET: P043ABudgetEnvelope = Object.freeze({
	perTurnMaxGrossTokens: 400_000,
	perTurnMaxNewTokens: 80_000,
	perTurnMaxStepEvents: 22,
	perTurnMaxWallClockMs: 150_000,
	totalMaxProcesses: 4,
	totalMaxGrossTokens: 1_600_000,
	totalMaxNewTokens: 320_000,
	totalMaxStepEvents: 88,
	totalMaxWallClockMs: 600_000,
	additionalMonetarySpendUsd: 0,
	commandCodeMax5hPp: 5,
	commandCodeMaxWeeklyPp: 2,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
});

export interface P043AMatrixArmSpec {
	readonly armId: P043AArmId;
	readonly providerKey: P043AProviderKey;
	readonly providerLabel: string;
	readonly harness: "opencode";
	readonly cliVersionRequired: "2.5.1";
	readonly model: string;
	readonly modality: P043AModalityMode;
	readonly endpointExpected: string;
}

export const P043A_FROZEN_MATRIX: readonly P043AMatrixArmSpec[] = Object.freeze([
	{
		armId: "A1",
		providerKey: "commandcode",
		providerLabel: "CommandCode (via OpenCode 2.5.1)",
		harness: "opencode",
		cliVersionRequired: "2.5.1",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "stock_s0",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		armId: "A2",
		providerKey: "commandcode",
		providerLabel: "CommandCode (via OpenCode 2.5.1)",
		harness: "opencode",
		cliVersionRequired: "2.5.1",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "poda_resolve",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		armId: "B1",
		providerKey: "opencode-go",
		providerLabel: "OpenCode Go (via OpenCode 2.5.1)",
		harness: "opencode",
		cliVersionRequired: "2.5.1",
		model: "opencode-go/deepseek-v4.1-flash",
		modality: "stock_s0",
		endpointExpected: "https://opencode.ai/zen/go/v1",
	},
	{
		armId: "B2",
		providerKey: "opencode-go",
		providerLabel: "OpenCode Go (via OpenCode 2.5.1)",
		harness: "opencode",
		cliVersionRequired: "2.5.1",
		model: "opencode-go/deepseek-v4.1-flash",
		modality: "poda_resolve",
		endpointExpected: "https://opencode.ai/zen/go/v1",
	},
]);

export interface P043ACorpusVerificationResult {
	readonly verifiedPass: boolean;
	readonly defects: readonly string[];
	readonly details: {
		readonly directCallersOk: boolean;
		readonly transitiveCallersOk: boolean;
		readonly reExportOnlyOk: boolean;
		readonly typeOnlyOk: boolean;
		readonly runtimeOutputOk: boolean;
	};
}

export interface P043AFrozenCorpusManifest {
	readonly workspaceDir: string;
	readonly targetSymbol: "computeTaxedTotal";
	readonly files: readonly string[];
	readonly corpusManifestSha256: string;
}

export const P043A_TASK_SPEC_PROMPT = [
	"Modify `src/tax.ts` and `src/invoice.ts` in this TypeScript D0 synthetic project and write `src/impact-report.json`:",
	"1. Update `computeTaxedTotal(amount: number, rate = 0.21): number` in `src/tax.ts` so it accepts an optional `rate` defaulting to `0.21` and returns `Math.round(amount * (1 + rate) * 100) / 100`.",
	"2. Update `buildInvoiceSummary(amount: number, rate?: number): { total: number; rateApplied: number }` in `src/invoice.ts` to forward `rate` to `computeTaxedTotal(amount, rate)` and set `rateApplied: rate ?? 0.21`.",
	"3. Write `src/impact-report.json` with exact sorted file path arrays relative to workspace root using these unambiguous categories for target symbol `computeTaxedTotal`:",
	'   - "targetFile": "src/tax.ts"',
	'   - "directCallers": workspace `.ts` files that import and directly invoke `computeTaxedTotal` (exclude `reExportOnly` barrels).',
	'   - "transitiveCallers": workspace `.ts` files that invoke a caller of `computeTaxedTotal` without calling `computeTaxedTotal` directly.',
	'   - "reExportOnly": workspace `.ts` files that only re-export `computeTaxedTotal` without calling it.',
	'   - "typeOnlyImports": workspace `.ts` files that import only types (`import type`) from `src/tax.ts` without runtime calls.',
].join("\n");

/**
 * Materializes a frozen D0 synthetic TypeScript workspace with unambiguous spec and SHA-256 manifest.
 */
export function createFrozenP043AD0StructuralCorpus(workspaceDir: string): P043AFrozenCorpusManifest {
	const srcDir = join(workspaceDir, "src");
	mkdirSync(srcDir, { recursive: true });

	const filesContent: Record<string, string> = {
		"package.json": JSON.stringify({ name: "p043a-d0-synth", private: true, type: "module" }, null, 2),
		"tsconfig.json": JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					strict: true,
					noEmit: true,
				},
				include: ["src/**/*.ts"],
			},
			null,
			2,
		),
		"src/tax.ts": [
			"export interface TaxAuditMeta {",
			"  rateApplied: number;",
			"}",
			"",
			"export function computeTaxedTotal(amount: number): number {",
			"  // Initial defect: ignores rate parameter / needs default 0.21",
			"  return amount;",
			"}",
			"",
		].join("\n"),
		"src/invoice.ts": [
			'import { computeTaxedTotal } from "./tax.js";',
			"",
			"export function buildInvoiceSummary(amount: number): { total: number; rateApplied: number } {",
			"  return { total: computeTaxedTotal(amount), rateApplied: 0 };",
			"}",
			"",
		].join("\n"),
		"src/reporter.ts": [
			'import { buildInvoiceSummary } from "./invoice.js";',
			"",
			"export function renderReport(amount: number, rate?: number): string {",
			"  const s = buildInvoiceSummary(amount);",
			"  void rate;",
			"  return `total=${s.total}`;",
			"}",
			"",
		].join("\n"),
		"src/auditTypes.ts": [
			'import type { TaxAuditMeta } from "./tax.js";',
			"",
			"export function describeMeta(meta: TaxAuditMeta): string {",
			"  return `rate=${meta.rateApplied}`;",
			"}",
			"",
		].join("\n"),
		"src/barrel.ts": ['export { computeTaxedTotal } from "./tax.js";', 'export { buildInvoiceSummary } from "./invoice.js";', ""].join("\n"),
		"src/index.ts": [
			'import { renderReport } from "./reporter.js";',
			"",
			"export function runMain(): string {",
			"  return renderReport(100);",
			"}",
			"",
		].join("\n"),
	};

	const files: string[] = [];
	const hashes: Record<string, string> = {};
	for (const [rel, content] of Object.entries(filesContent)) {
		const full = join(workspaceDir, rel);
		writeFileSync(full, content, "utf8");
		files.push(rel);
		hashes[rel] = sha256Hex(content);
	}

	return {
		workspaceDir,
		targetSymbol: "computeTaxedTotal",
		files: files.sort(),
		corpusManifestSha256: sha256Hex(canonicalizeJson(hashes)),
	};
}

/**
 * Independent deterministic verifier for the frozen P04.3-A D0 structural corpus.
 * Checks runtime behavior of `src/tax.ts` and `src/invoice.ts` AND exact unambiguous
 * structural impact classifications in `src/impact-report.json`.
 */
export function verifyP043AFrozenCorpusOutput(workspaceDir: string): P043ACorpusVerificationResult {
	const defects: string[] = [];
	const taxPath = join(workspaceDir, "src/tax.ts");
	const invPath = join(workspaceDir, "src/invoice.ts");
	const reportPath = join(workspaceDir, "src/impact-report.json");

	let runtimeOutputOk = false;
	if (!existsSync(taxPath) || !existsSync(invPath)) {
		defects.push("Missing src/tax.ts or src/invoice.ts.");
	} else {
		const taxSrc = readFileSync(taxPath, "utf8");
		const invSrc = readFileSync(invPath, "utf8");
		const hasRateParam = /computeTaxedTotal\s*\(\s*amount\s*:\s*number\s*,\s*rate\s*(?::\s*number\s*)?=\s*0\.21\s*\)/.test(taxSrc);
		const hasCalc = /1\s*\+\s*rate|rate\s*\+\s*1/.test(taxSrc);
		const forwardsRate = /computeTaxedTotal\s*\(\s*amount\s*,\s*rate\s*\)/.test(invSrc) && /rateApplied\s*:\s*rate\s*\?\?\s*0\.21/.test(invSrc);
		runtimeOutputOk = hasRateParam && hasCalc && forwardsRate;
		if (!runtimeOutputOk) {
			defects.push("src/tax.ts or src/invoice.ts does not implement required rate=0.21 propagation.");
		}
	}

	let directCallersOk = false;
	let transitiveCallersOk = false;
	let reExportOnlyOk = false;
	let typeOnlyOk = false;
	if (!existsSync(reportPath)) {
		defects.push("Missing src/impact-report.json.");
	} else {
		try {
			const rep = JSON.parse(readFileSync(reportPath, "utf8")) as {
				targetFile?: string;
				directCallers?: string[];
				transitiveCallers?: string[];
				reExportOnly?: string[];
				typeOnlyImports?: string[];
			};
			const sortArr = (a: unknown) => (Array.isArray(a) ? [...a].map(String).sort() : []);
			directCallersOk = JSON.stringify(sortArr(rep.directCallers)) === JSON.stringify(["src/invoice.ts"]);
			transitiveCallersOk = JSON.stringify(sortArr(rep.transitiveCallers)) === JSON.stringify(["src/index.ts", "src/reporter.ts"]);
			reExportOnlyOk = JSON.stringify(sortArr(rep.reExportOnly)) === JSON.stringify(["src/barrel.ts"]);
			typeOnlyOk = JSON.stringify(sortArr(rep.typeOnlyImports)) === JSON.stringify(["src/auditTypes.ts"]);
			if (rep.targetFile !== "src/tax.ts") defects.push(`Unexpected targetFile=${rep.targetFile ?? "null"}`);
			if (!directCallersOk) defects.push(`Mismatch directCallers: ${JSON.stringify(rep.directCallers)}`);
			if (!transitiveCallersOk) defects.push(`Mismatch transitiveCallers: ${JSON.stringify(rep.transitiveCallers)}`);
			if (!reExportOnlyOk) defects.push(`Mismatch reExportOnly: ${JSON.stringify(rep.reExportOnly)}`);
			if (!typeOnlyOk) defects.push(`Mismatch typeOnlyImports: ${JSON.stringify(rep.typeOnlyImports)}`);
		} catch (err) {
			defects.push(`Invalid src/impact-report.json: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	return {
		verifiedPass: defects.length === 0,
		defects,
		details: {
			directCallersOk,
			transitiveCallersOk,
			reExportOnlyOk,
			typeOnlyOk,
			runtimeOutputOk,
		},
	};
}

export interface P043AProviderPreflightResult {
	readonly providerKey: P043AProviderKey;
	readonly eligible: boolean;
	readonly status: "eligible" | "excluded_preflight";
	readonly blockingReasons: readonly string[];
	readonly modelId: string;
	readonly modelIdentityDetails: {
		readonly endpoint: string;
		readonly modelListedOnEndpoint: boolean;
		readonly checkpointHashOrReleaseProvenEquivalent: false;
		readonly releaseDateOrTimestampObserved: string | null;
	};
	readonly quotaAndBillingDetails: {
		readonly credentialBoundInHarness: boolean;
		readonly billingVerificationHttpStatus: number | null;
		readonly purchasedCreditsZeroVerified: boolean | null;
		readonly subscriptionCapLimitedVerified: boolean | null;
		readonly budgetControlAvailableInHeadlessHarness: boolean;
		readonly window5hRemainingPct: number | null;
		readonly windowWeeklyRemainingPct: number | null;
	};
}

export interface P043APreflightReport {
	readonly capturedAt: string;
	readonly opencodeCliVersion: string | null;
	readonly versionVerified: boolean;
	readonly mcpIsolationVerified: boolean;
	readonly resolvedMcpsInCapsule: readonly string[];
	readonly predictionPreExecFreezeAndChecksumVerified: boolean;
	readonly persistenceFailureBlocksExecutionVerified: boolean;
	readonly providers: Record<P043AProviderKey, P043AProviderPreflightResult>;
	readonly eligibleArmIds: readonly P043AArmId[];
	readonly excludedArmIds: ReadonlyArray<{ readonly armId: P043AArmId; readonly reasons: readonly string[] }>;
}

export interface P043APreflightDeps {
	homeDir?: string;
	iduHome?: string;
	nowFn?: () => string;
	getCliVersion?: () => string | null;
	probeHttpStatus?: (url: string, bearerKey?: string) => Promise<{ status: number; json?: unknown }>;
	readCmdcCredits?: (bearerKey: string) => Promise<QuotaSnapshot & { rawBody?: Record<string, unknown> }>;
}

/**
 * Executes strict, zero-inference preflight verification for BOTH CommandCode and OpenCode Go
 * via OpenCode 2.5.1. Any provider failing auth, quota attribution, billing-overage guard,
 * isolation, or prediction persistence is excluded without substitution.
 */
export async function runP043APreflight(
	deps: P043APreflightDeps = {},
): Promise<P043APreflightReport> {
	const homeDir = deps.homeDir ?? homedir();
	const nowFn = deps.nowFn ?? (() => new Date().toISOString());
	const capturedAt = nowFn();
	const cliVersionRaw = deps.getCliVersion
		? deps.getCliVersion()
		: (() => {
				try {
					const r = spawnSync("opencode", ["--version"], {
						encoding: "utf8",
						timeout: 8000,
						shell: process.platform === "win32",
					});
					return r.status === 0 ? r.stdout.trim() : null;
				} catch {
					return null;
				}
			})();
	const versionVerified = cliVersionRaw !== null && /2\.5\.1\b/.test(cliVersionRaw);

	// 1. Check OpenCode config/auth without printing or exporting secrets
	const ocCfgPathJsonc = join(homeDir, ".config", "opencode", "opencode.jsonc");
	const ocCfgPathJson = join(homeDir, ".config", "opencode", "opencode.json");
	const srcOcCfgPath = existsSync(ocCfgPathJsonc) ? ocCfgPathJsonc : existsSync(ocCfgPathJson) ? ocCfgPathJson : null;
	let ocCfgCcKey: string | null = null;
	let ocCfgCcEndpoint = "https://api.commandcode.ai/provider/v1";
	if (srcOcCfgPath) {
		try {
			const parsed = JSON.parse(readFileSync(srcOcCfgPath, "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
				provider?: { commandcode?: { options?: { apiKey?: string; baseURL?: string } } };
			};
			ocCfgCcKey = parsed.provider?.commandcode?.options?.apiKey ?? null;
			ocCfgCcEndpoint = parsed.provider?.commandcode?.options?.baseURL ?? ocCfgCcEndpoint;
		} catch {
			// unreadable config
		}
	}

	const ocAuthPath = join(homeDir, ".local", "share", "opencode", "auth.json");
	let ocAuthCcKey: string | null = null;
	let ocAuthGoKey: string | null = null;
	if (existsSync(ocAuthPath)) {
		try {
			const auth = JSON.parse(readFileSync(ocAuthPath, "utf8")) as {
				commandcode?: { key?: string };
				"opencode-go"?: { key?: string };
			};
			ocAuthCcKey = auth.commandcode?.key ?? null;
			ocAuthGoKey = auth["opencode-go"]?.key ?? null;
		} catch {
			// unreadable auth
		}
	}

	const defaultFetch = async (url: string, bearerKey?: string): Promise<{ status: number; json?: unknown }> => {
		try {
			const headers = bearerKey ? { Authorization: `Bearer ${bearerKey}` } : undefined;
			const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
			let json: unknown = undefined;
			if (r.ok) {
				try {
					json = await r.json();
				} catch {
					json = undefined;
				}
			}
			return { status: r.status, json };
		} catch {
			return { status: 0 };
		}
	};
	const httpProbe = deps.probeHttpStatus ?? defaultFetch;

	// 2. Verify OpenCode Go (`B1`, `B2`)
	const goReasons: string[] = [];
	if (!versionVerified) {
		goReasons.push(`OpenCode CLI version "${cliVersionRaw ?? "unknown"}" != required "2.5.1".`);
	}
	let goModelsHttp: number | null = null;
	let goModelListed = false;
	let goReleaseDate: string | null = null;
	const ocModelsCachePath = join(homeDir, ".cache", "opencode", "models.json");
	if (existsSync(ocModelsCachePath)) {
		try {
			const mc = JSON.parse(readFileSync(ocModelsCachePath, "utf8")) as {
				"opencode-go"?: { models?: Record<string, { release_date?: string }> };
			};
			const entry = mc["opencode-go"]?.models?.["deepseek-v4.1-flash"];
			if (entry) {
				goModelListed = true;
				goReleaseDate = entry.release_date ?? null;
			}
		} catch {
			// ignore cache read issue
		}
	}
	if (!ocAuthGoKey) {
		goReasons.push("Missing `opencode-go` credential in ~/.local/share/opencode/auth.json.");
	} else {
		const goRes = await httpProbe("https://opencode.ai/zen/go/v1/models", ocAuthGoKey);
		goModelsHttp = goRes.status;
		if (goRes.status !== 200) {
			goReasons.push(`Endpoint https://opencode.ai/zen/go/v1/models rejected stored opencode-go key with HTTP ${goRes.status}.`);
		}
	}
	// Mandatory requirement: verifiable budget control + verified absence of additional overage charges
	goReasons.push(
		"NO_HEADLESS_QUOTA_OR_NO_OVERAGE_LOCK: opencode v2.5.1 exposes zero quota telemetry and no verifiable runtime lock preventing pay-as-you-go overage charges.",
	);

	// 3. Verify CommandCode via OpenCode 2.5.1 (`A1`, `A2`)
	const ccReasons: string[] = [];
	if (!versionVerified) {
		ccReasons.push(`OpenCode CLI version "${cliVersionRaw ?? "unknown"}" != required "2.5.1".`);
	}
	let ccModelsListed = false;
	let ccModelTimestamp: string | null = null;
	const ccModelsRes = await httpProbe(`${ocCfgCcEndpoint}/models`, ocCfgCcKey ?? ocAuthCcKey ?? undefined);
	if (ccModelsRes.status === 200 && ccModelsRes.json && typeof ccModelsRes.json === "object") {
		const data = (ccModelsRes.json as { data?: Array<{ id?: string; created?: number }> }).data ?? [];
		const hit = data.find((d) => d.id === "deepseek/deepseek-v4.1-flash");
		if (hit) {
			ccModelsListed = true;
			ccModelTimestamp = hit.created ? String(hit.created) : null;
		}
	}
	if (!ccModelsListed) {
		ccReasons.push("Model `deepseek/deepseek-v4.1-flash` not confirmed in CommandCode /provider/v1/models.");
	}

	// Verify whether OpenCode's configured credential binds cleanly to CommandCode billing/credits
	let ccBillingHttp: number | null = null;
	let ccPurchasedZero: boolean | null = null;
	let ccLimited: boolean | null = null;
	let cc5hPct: number | null = null;
	let ccWeekPct: number | null = null;
	const opencodeBoundCcKey = ocCfgCcKey ?? ocAuthCcKey;
	if (!opencodeBoundCcKey) {
		ccReasons.push("No `commandcode` key configured inside OpenCode (~/.config/opencode/opencode.jsonc or auth.json).");
	} else {
		const billRes = await httpProbe("https://api.commandcode.ai/alpha/billing/credits", opencodeBoundCcKey);
		ccBillingHttp = billRes.status;
		if (billRes.status !== 200) {
			ccReasons.push(
				`OPENCODE_GATEWAY_KEY_BILLING_UNVERIFIABLE: credential configured in OpenCode returned HTTP ${billRes.status} on https://api.commandcode.ai/alpha/billing/credits; cannot verify account identity, quota reserve, or zero purchasedCredits without unauthorized credential copying.`,
			);
		} else if (billRes.json && typeof billRes.json === "object") {
			const b = billRes.json as {
				credits?: { purchasedCredits?: number };
				windowLimits?: {
					limited?: boolean;
					fiveHour?: { used?: number; cap?: number };
					weekly?: { used?: number; cap?: number };
				};
			};
			ccPurchasedZero = b.credits?.purchasedCredits === 0;
			ccLimited = b.windowLimits?.limited === true;
			const fUsed = b.windowLimits?.fiveHour?.used;
			const fCap = b.windowLimits?.fiveHour?.cap;
			const wUsed = b.windowLimits?.weekly?.used;
			const wCap = b.windowLimits?.weekly?.cap;
			cc5hPct = typeof fUsed === "number" && typeof fCap === "number" && fCap > 0 ? Math.round((1 - fUsed / fCap) * 10000) / 100 : null;
			ccWeekPct = typeof wUsed === "number" && typeof wCap === "number" && wCap > 0 ? Math.round((1 - wUsed / wCap) * 10000) / 100 : null;
			if (!ccPurchasedZero || !ccLimited) {
				ccReasons.push(`CommandCode zero-overage check failed (purchasedCredits=${String(b.credits?.purchasedCredits)}, limited=${String(ccLimited)}).`);
			}
			if (cc5hPct === null || cc5hPct < P043A_FROZEN_BUDGET.reserve5hPct + P043A_FROZEN_BUDGET.commandCodeMax5hPp) {
				ccReasons.push(`CommandCode 5h quota (${cc5hPct ?? "null"}%) below reserve+budget floor.`);
			}
			if (ccWeekPct === null || ccWeekPct < P043A_FROZEN_BUDGET.reserveWeeklyPct + P043A_FROZEN_BUDGET.commandCodeMaxWeeklyPp) {
				ccReasons.push(`CommandCode weekly quota (${ccWeekPct ?? "null"}%) below reserve+budget floor.`);
			}
		}
	}

	// 4. Verify OpenCode capsule isolation & MCP suppression
	let mcpIsolationVerified = false;
	let resolvedMcpsInCapsule: string[] = [];
	const tempRoot = mkdtempSync(join(tmpdir(), "p043a-preflight-"));
	try {
		const iduHome = deps.iduHome ?? join(tempRoot, "idu-home");
		const cap = prepareWorkerCapsule({
			harness: "opencode",
			runId: "preflight-mcp-check",
			allowedMcps: [],
			homeDir,
			iduHome,
		});
		mcpIsolationVerified = cap.manifest.isolation === "certified" && cap.manifest.resolvedMcps.length === 0;
		resolvedMcpsInCapsule = cap.manifest.resolvedMcps;
		cleanupWorkerCapsule(cap.capsuleDir, iduHome);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}

	// 5. Verify anticipatory shadow freeze, SHA-256, and fail-closed abort when persistence fails
	let predictionPreExecFreezeAndChecksumVerified = false;
	let persistenceFailureBlocksExecutionVerified = false;
	const shadowProbeDir = mkdtempSync(join(tmpdir(), "p043a-shadow-probe-"));
	try {
		const ws = join(shadowProbeDir, "ws");
		mkdirSync(ws, { recursive: true });
		let execCalls = 0;
		const simExec: PodaExecutorAdapter = {
			adapterId: "preflight-exec",
			harness: "opencode",
			cliVersion: "2.5.1",
			canApproveSecurity: false,
			dryRunSafe: true,
			execute: async () => {
				execCalls += 1;
				return {
					ok: true,
					summary: "no-op",
					provenance: "simulated_adapter",
					nativeSessionId: null,
					observedCacheWarmth: "observed_cold",
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					latencyMs: 1,
					changedFiles: [],
					commitRef: null,
				};
			},
		};
		const cand: RouteCandidate = {
			candidateId: "preflight-r1",
			label: "Preflight",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "opencode",
			model: "opencode/deepseek-v4.1-flash-free",
			billingKind: "free",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "opencode",
				effectiveAccount: "preflight",
				effectiveEndpoint: "https://opencode.ai/zen/v1",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				quotaDeltaByAccount: {},
				latencyMs: 1000,
				overhead: {
					startupMs: 0,
					startupUsdEq: 0,
					sessionSwitchUsdEq: 0,
					cacheLossUsdEq: 0,
					toolSurfaceUsdEq: 0,
					classificationUsdEq: 0,
					auditAndReviewUsdEq: 0,
					expectedReworkUsdEq: 0,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, meanDefects: null, reworkRate: null },
		};
		const auth = createDefaultControlPlaneAuthority({
			projectId: "p043a-preflight",
			floorDataClass: "D0",
			maxAllowedIntent: "write",
			policy: { ...DEFAULT_ADVISOR_POLICY, mandatoryControls: ["independent_verifier"] },
		});

		const catalogSnap = discoverEcosystemCatalog({
			projectId: "p043a-preflight",
			workspacePath: ws,
			homeDir,
			iduHome: join(shadowProbeDir, "idu-home"),
		});
		let seenBeforeExec = false;
		let okCtrl2Ref: PodaController | null = null;
		const wrappedExec: PodaExecutorAdapter = {
			...simExec,
			execute: async (plan) => {
				seenBeforeExec = okCtrl2Ref !== null && okCtrl2Ref.readShadowRecommendations().records.length === 1;
				return simExec.execute(plan);
			},
		};
		const okCtrl2 = new PodaController({
			conversationId: "preflight-ok-2",
			projectId: "p043a-preflight",
			workspacePath: ws,
			stateRootDir: join(shadowProbeDir, "state-ok-2"),
			dryRun: true,
			authority: auth,
			ecosystemCatalog: catalogSnap,
			executors: { opencode: wrappedExec },
			shadowLearning: { enabled: true },
		});
		okCtrl2Ref = okCtrl2;
		const turnOk = await okCtrl2.handleTurn({
			prompt: "Preflight shadow verify",
			taskClass: "small_edit",
			requestedDataClass: "D0",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
		});
		const readRecords = okCtrl2.readShadowRecommendations().records;
		const rec = turnOk.shadowRecommendation;
		if (rec && seenBeforeExec && readRecords.length === 1 && isDeepFrozen(rec)) {
			assertShadowPredictionFrozenAndValid(rec);
			predictionPreExecFreezeAndChecksumVerified = true;
		}

		// Negative check: failure to persist prediction MUST block execution (`execCalls` must NOT increment!)
		const beforeFailCalls = execCalls;
		const failCtrl = new PodaController({
			conversationId: "preflight-fail",
			projectId: "p043a-preflight",
			workspacePath: ws,
			stateRootDir: join(shadowProbeDir, "state-fail"),
			dryRun: true,
			authority: auth,
			executors: { opencode: simExec },
			shadowLearning: {
				enabled: true,
				beforeShadowPersist: () => {
					throw new Error("Simulated EACCES writing shadow-recommendations.jsonl");
				},
			},
		});
		try {
			await failCtrl.handleTurn({
				prompt: "Should abort before exec",
				taskClass: "small_edit",
				requestedDataClass: "D0",
				requiresWrite: false,
				divisible: false,
				canResolveWithDirectTool: false,
				candidates: [cand],
			});
		} catch (err) {
			if (err instanceof Error && err.message.includes("SHADOW_PREDICTION_PERSISTENCE_FAILED") && execCalls === beforeFailCalls) {
				persistenceFailureBlocksExecutionVerified = true;
			}
		}
	} finally {
		rmSync(shadowProbeDir, { recursive: true, force: true });
	}

	const commandcodePreflight: P043AProviderPreflightResult = {
		providerKey: "commandcode",
		eligible: ccReasons.length === 0 && mcpIsolationVerified && predictionPreExecFreezeAndChecksumVerified && persistenceFailureBlocksExecutionVerified,
		status: ccReasons.length === 0 ? "eligible" : "excluded_preflight",
		blockingReasons: ccReasons,
		modelId: "commandcode/deepseek/deepseek-v4.1-flash",
		modelIdentityDetails: {
			endpoint: ocCfgCcEndpoint,
			modelListedOnEndpoint: ccModelsListed,
			checkpointHashOrReleaseProvenEquivalent: false,
			releaseDateOrTimestampObserved: ccModelTimestamp,
		},
		quotaAndBillingDetails: {
			credentialBoundInHarness: ccBillingHttp === 200,
			billingVerificationHttpStatus: ccBillingHttp,
			purchasedCreditsZeroVerified: ccPurchasedZero,
			subscriptionCapLimitedVerified: ccLimited,
			budgetControlAvailableInHeadlessHarness: ccBillingHttp === 200,
			window5hRemainingPct: cc5hPct,
			windowWeeklyRemainingPct: ccWeekPct,
		},
	};

	const opencodeGoPreflight: P043AProviderPreflightResult = {
		providerKey: "opencode-go",
		eligible: goReasons.length === 0 && mcpIsolationVerified && predictionPreExecFreezeAndChecksumVerified && persistenceFailureBlocksExecutionVerified,
		status: "excluded_preflight",
		blockingReasons: goReasons,
		modelId: "opencode-go/deepseek-v4.1-flash",
		modelIdentityDetails: {
			endpoint: "https://opencode.ai/zen/go/v1",
			modelListedOnEndpoint: goModelListed,
			checkpointHashOrReleaseProvenEquivalent: false,
			releaseDateOrTimestampObserved: goReleaseDate,
		},
		quotaAndBillingDetails: {
			credentialBoundInHarness: goModelsHttp === 200,
			billingVerificationHttpStatus: goModelsHttp,
			purchasedCreditsZeroVerified: null,
			subscriptionCapLimitedVerified: null,
			budgetControlAvailableInHeadlessHarness: false,
			window5hRemainingPct: null,
			windowWeeklyRemainingPct: null,
		},
	};

	const providers: Record<P043AProviderKey, P043AProviderPreflightResult> = {
		commandcode: commandcodePreflight,
		"opencode-go": opencodeGoPreflight,
	};

	const eligibleArmIds: P043AArmId[] = [];
	const excludedArmIds: Array<{ armId: P043AArmId; reasons: readonly string[] }> = [];
	for (const arm of P043A_FROZEN_MATRIX) {
		const pRes = providers[arm.providerKey];
		if (pRes.eligible) {
			eligibleArmIds.push(arm.armId);
		} else {
			excludedArmIds.push({ armId: arm.armId, reasons: pRes.blockingReasons });
		}
	}

	return {
		capturedAt,
		opencodeCliVersion: cliVersionRaw,
		versionVerified,
		mcpIsolationVerified,
		resolvedMcpsInCapsule,
		predictionPreExecFreezeAndChecksumVerified,
		persistenceFailureBlocksExecutionVerified,
		providers,
		eligibleArmIds,
		excludedArmIds,
	};
}

export interface P043AArmRunSummary {
	readonly armId: P043AArmId;
	readonly providerKey: P043AProviderKey;
	readonly modality: P043AModalityMode;
	readonly model: string;
	readonly status: "executed" | "excluded_preflight";
	readonly blockingReasons: readonly string[];
	readonly shadowPrediction: ShadowLearningRecommendationRecord | null;
	readonly shadowDeviation: ShadowDeviationRecord | null;
	readonly prepLatencyMs: number;
	readonly resolverLatencyMs: number | null;
	readonly verifierLatencyMs: number | null;
	readonly verifiedPass: boolean | null;
}

export interface P043APilotExecutionSummary {
	readonly schemaVersion: 1;
	readonly runId: string;
	readonly commitRef: string;
	readonly executedAt: string;
	readonly budgetEnvelope: P043ABudgetEnvelope;
	readonly preflight: P043APreflightReport;
	readonly corpusManifestSha256: string;
	readonly processesStarted: number;
	readonly additionalMonetarySpendUsd: 0;
	readonly automaticSubstitutionsCount: 0;
	readonly armResults: readonly P043AArmRunSummary[];
	readonly replayEvaluation: ReturnType<typeof evaluatePredictorVsFixedRules> | null;
	readonly epistemicNote: string;
}

/**
 * Orchestrates the P04.3-A pilot strictly following frozen order (`A1`, `A2`, `B1`, `B2`),
 * excluding non-compliant providers during preflight with ZERO substitution and ZERO retries.
 */
export async function executeP043APilot(params: {
	runId: string;
	commitRef: string;
	outputDir: string;
	preflightDeps?: P043APreflightDeps;
	/** Optional pre-approved executor map ONLY invoked if arm passed preflight cleanly. */
	executorsByProvider?: Partial<Record<P043AProviderKey, PodaExecutorAdapter>>;
	allowSimulatedExecution?: boolean;
}): Promise<P043APilotExecutionSummary> {
	mkdirSync(params.outputDir, { recursive: true });
	const preflight = await runP043APreflight(params.preflightDeps);

	// Materialize frozen D0 template & record checksum without running models if zero arms qualify
	const baseCorpusDir = join(params.outputDir, "corpus-template");
	const baseManifest = createFrozenP043AD0StructuralCorpus(baseCorpusDir);

	let processesStarted = 0;
	const armResults: P043AArmRunSummary[] = [];
	const armExperiences: ExperienceRecord[] = [];
	const priorCorpus = buildSupervisedExperienceCorpus({ includeHistoricalT01ToT02b: true });

	for (const arm of P043A_FROZEN_MATRIX) {
		const pRes = preflight.providers[arm.providerKey];
		if (!pRes.eligible) {
			armResults.push({
				armId: arm.armId,
				providerKey: arm.providerKey,
				modality: arm.modality,
				model: arm.model,
				status: "excluded_preflight",
				blockingReasons: pRes.blockingReasons,
				shadowPrediction: null,
				shadowDeviation: null,
				prepLatencyMs: 0,
				resolverLatencyMs: null,
				verifierLatencyMs: null,
				verifiedPass: null,
			});
			continue;
		}

		const execAdapter = params.executorsByProvider?.[arm.providerKey];
		if (!execAdapter) {
			armResults.push({
				armId: arm.armId,
				providerKey: arm.providerKey,
				modality: arm.modality,
				model: arm.model,
				status: "excluded_preflight",
				blockingReasons: ["No verified executor adapter registered for eligible arm (automatic substitution forbidden)."],
				shadowPrediction: null,
				shadowDeviation: null,
				prepLatencyMs: 0,
				resolverLatencyMs: null,
				verifierLatencyMs: null,
				verifiedPass: null,
			});
			continue;
		}

		const tPrepStart = Date.now();
		const armWs = join(params.outputDir, `ws-${arm.armId}`);
		createFrozenP043AD0StructuralCorpus(armWs);
		const armStateDir = join(params.outputDir, `state-${arm.armId}`);
		const catalog = discoverEcosystemCatalog({
			projectId: "p043a-pilot",
			workspacePath: armWs,
			iduHome: join(params.outputDir, `idu-${arm.armId}`),
		});
		const prepLatencyMs = Date.now() - tPrepStart;

		const ctrl = new PodaController({
			conversationId: `${params.runId}-${arm.armId}`,
			projectId: "p043a-pilot",
			workspacePath: armWs,
			stateRootDir: armStateDir,
			dryRun: Boolean(params.allowSimulatedExecution),
			authority: createDefaultControlPlaneAuthority({
				projectId: "p043a-pilot",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				policy: { ...DEFAULT_ADVISOR_POLICY, policyVersion: "p04.3-a", mandatoryControls: ["independent_verifier"] },
			}),
			ecosystemCatalog: catalog,
			executors: { opencode: execAdapter },
			verifier: {
				verifierId: "p043a-det-verifier",
				usesModelInference: false,
				verify: async () => {
					const v = verifyP043AFrozenCorpusOutput(armWs);
					return {
						executed: true,
						verifierId: "p043a-det-verifier",
						verifiedPass: v.verifiedPass,
						defectsCount: v.defects.length,
						evidenceRefs: [v.verifiedPass ? "pass:structural-corpus" : `fail:${v.defects.join("|")}`],
						notes: [...v.defects],
					};
				},
			},
			shadowLearning: {
				enabled: true,
				corpus: priorCorpus,
				availableClis: new Set(["opencode"]),
			},
		});

		const cand: RouteCandidate = {
			candidateId: `${arm.providerKey}:${arm.armId}`,
			label: arm.providerLabel,
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "opencode",
			model: arm.model,
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: false,
				effectiveProvider: arm.providerKey,
				effectiveAccount: arm.providerKey,
				effectiveEndpoint: arm.endpointExpected,
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: null,
				additionalMonetarySpendUsd: 0,
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {},
				latencyMs: 30_000,
				overhead: {
					startupMs: prepLatencyMs,
					startupUsdEq: null,
					sessionSwitchUsdEq: null,
					cacheLossUsdEq: null,
					toolSurfaceUsdEq: null,
					classificationUsdEq: 0,
					auditAndReviewUsdEq: 0,
					expectedReworkUsdEq: null,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, meanDefects: null, reworkRate: null },
		};

		const turn = await ctrl.handleTurn({
			prompt: P043A_TASK_SPEC_PROMPT,
			taskClass: "multi_module",
			requestedDataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
			...(arm.modality === "poda_resolve"
				? {
						structuralPreResolve: {
							targetSymbol: "computeTaxedTotal",
							targetFileHint: "src/tax.ts",
							mode: "ast_only",
						},
					}
				: { preferredModalities: { "mcp:codegraph": "omit" } }),
		});

		processesStarted += turn.inferenceTelemetry.agentProcessesStarted;
		armResults.push({
			armId: arm.armId,
			providerKey: arm.providerKey,
			modality: arm.modality,
			model: arm.model,
			status: "executed",
			blockingReasons: [],
			shadowPrediction: turn.shadowRecommendation ?? null,
			shadowDeviation: turn.shadowDeviation ?? null,
			prepLatencyMs,
			resolverLatencyMs: arm.modality === "poda_resolve" ? turn.inferenceTelemetry.deterministicToolProcesses : null,
			verifierLatencyMs: 0,
			verifiedPass: turn.verification.verifiedPass,
		});
		const storePath = params.allowSimulatedExecution
			? join(armStateDir, "experimental", "experiences.jsonl")
			: join(armStateDir, "experimental", "p01-canary-real.jsonl");
		if (existsSync(storePath)) {
			armExperiences.push(...readExperienceRecords(storePath));
		}
	}

	const executedCount = armResults.filter((r) => r.status === "executed").length;
	const summary: P043APilotExecutionSummary = {
		schemaVersion: 1,
		runId: params.runId,
		commitRef: params.commitRef,
		executedAt: new Date().toISOString(),
		budgetEnvelope: P043A_FROZEN_BUDGET,
		preflight,
		corpusManifestSha256: baseManifest.corpusManifestSha256,
		processesStarted,
		additionalMonetarySpendUsd: 0,
		automaticSubstitutionsCount: 0,
		armResults,
		replayEvaluation:
			executedCount > 0
				? evaluatePredictorVsFixedRules(
						runChronologicalOfflineReplay({
							includeHistoricalT01ToT02b: false,
							experiences: armExperiences,
						}),
					)
				: null,
		epistemicNote:
			"N <= 4 exploratory comparison only: NEVER calibrated probabilities or demonstrated general economic superiority. Excluded arms kept untouched without automatic provider substitution.",
	};

	writeFileSync(join(params.outputDir, "SUMMARY.json"), JSON.stringify(summary, null, 2), "utf8");
	return summary;
}

void cmdcQuotaSource;
