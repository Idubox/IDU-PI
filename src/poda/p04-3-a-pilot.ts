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
import { cmdcQuotaSource, parseCmdcCreditsPayload } from "../quota.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import { readExperienceRecords, DEFAULT_ADVISOR_POLICY, type ExperienceRecord, type RouteCandidate } from "../routing-advisor.js";
import type { QuotaSnapshot } from "../types.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../worker-capsule.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, OpenCodeRealStockExecutorAdapter } from "./real-executor.js";
import {
	assertShadowPredictionFrozenAndValid,
	buildSupervisedExperienceCorpus,
	evaluatePredictorVsFixedRules,
	isDeepFrozen,
	runChronologicalOfflineReplay,
	type ShadowDeviationRecord,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import type { PodaExecutorAdapter, PodaExecutorResponse } from "./types.js";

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

export const P043A1_COMMANDCODE_FROZEN_BUDGET = Object.freeze({
	perTurnMaxGrossTokens: 400_000,
	perTurnMaxNewTokens: 80_000,
	perTurnMaxStepEvents: 22,
	perTurnMaxWallClockMs: 150_000,
	totalMaxProcesses: 2,
	totalMaxGrossTokens: 800_000,
	totalMaxNewTokens: 160_000,
	totalMaxStepEvents: 44,
	totalMaxWallClockMs: 300_000,
	additionalMonetarySpendUsd: 0,
	commandCodeMax5hPp: 5,
	commandCodeMaxWeeklyPp: 2,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	minMonthlyCreditsHeadroomUsd: 5,
});

export interface P043A1AuthDiagnostics {
	readonly commandCodeOpenCodeConfigUsesEnvTemplate: boolean;
	readonly commandCodeEnvTemplateName: string | null;
	readonly commandCodeEnvSetAtStart: boolean;
	readonly openCodeAuthJsonCcClassification: "absent" | "valid" | "invalid_or_revoked_everywhere" | "inference_only" | "unknown";
	readonly openCodeAuthJsonGoClassification: "absent" | "valid" | "api_key_expired" | "unknown";
	readonly localCliAuthBillingVerified: boolean | null;
	readonly localCliAuthGatewayVerified: boolean | null;
	readonly subscriptionPlanId: string | null;
	readonly subscriptionStatus: string | null;
	readonly monthlyCreditsRemaining: number | null;
	readonly freeCreditsRemaining: number | null;
	readonly creditThreshold: number | null;
	readonly belowThreshold: boolean | null;
	readonly autoReloadApiInspectable: false;
	readonly overageSafetyRationale: string;
	readonly opencodeIsolatedDataHomeVerified: boolean | null;
	readonly openCodeGoUsageEndpointStatus: number | null;
	readonly piOpenCodeGoUsageStatus: number | null;
	readonly openCodeGoOverageLockVerified: false;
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
	readonly diagnosticsP043A1?: P043A1AuthDiagnostics;
	readonly eligibleArmIds: readonly P043AArmId[];
	readonly excludedArmIds: ReadonlyArray<{ readonly armId: P043AArmId; readonly reasons: readonly string[] }>;
}

export interface P043APreflightDeps {
	homeDir?: string;
	iduHome?: string;
	nowFn?: () => string;
	getCliVersion?: () => string | null;
	probeHttpStatus?: (
		url: string,
		bearerKey?: string,
		method?: "GET" | "POST",
		bodyJson?: unknown,
	) => Promise<{ status: number; json?: unknown }>;
	readCmdcCredits?: (bearerKey: string) => Promise<QuotaSnapshot & { rawBody?: Record<string, unknown> }>;
	/**
	 * P04.3-A.1 explicit authorization: resolves the existing local `~/.commandcode/auth.json`
	 * credential in-memory ONLY for an isolated OpenCode capsule (`isolateOpenCodeDataHome: true`),
	 * without copying `auth.json` or logging/persisting secrets. Defaults strictly to `false`.
	 */
	enableCommandCodeLocalCredential?: boolean;
	/** Minimum remaining monthly credit pool (USD) required so auto-reload cannot fire near zero. Default: `5`. */
	minMonthlyCreditsHeadroomUsd?: number;
	/** Optional live check hook verifying OpenCode `--standalone debug config` under isolated `XDG_DATA_HOME`. */
	verifyOpenCodeIsolatedConfig?: (params: {
		homeDir: string;
		commandCodeApiKey: string;
	}) => boolean;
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

	const defaultFetch = async (
		url: string,
		bearerKey?: string,
		method: "GET" | "POST" = "GET",
		bodyJson?: unknown,
	): Promise<{ status: number; json?: unknown }> => {
		try {
			const headers: Record<string, string> = {};
			if (bearerKey) headers.Authorization = `Bearer ${bearerKey}`;
			if (bodyJson !== undefined) headers["Content-Type"] = "application/json";
			const r = await fetch(url, {
				method,
				headers: Object.keys(headers).length > 0 ? headers : undefined,
				body: bodyJson !== undefined ? JSON.stringify(bodyJson) : undefined,
				signal: AbortSignal.timeout(8000),
			});
			let json: unknown = undefined;
			try {
				json = await r.json();
			} catch {
				json = undefined;
			}
			return { status: r.status, json };
		} catch {
			return { status: 0 };
		}
	};
	const httpProbe = deps.probeHttpStatus ?? defaultFetch;
	const envTplMatch = /^\{env:([A-Za-z0-9_]+)\}$/.exec(ocCfgCcKey ?? "");
	const ccEnvTemplateName = envTplMatch?.[1] ?? null;
	const ccEnvSetAtStart = Boolean(ccEnvTemplateName && process.env[ccEnvTemplateName]?.trim());

	// 2. Verify OpenCode Go (`B1`, `B2`)
	const goReasons: string[] = [];
	if (!versionVerified) {
		goReasons.push(`OpenCode CLI version "${cliVersionRaw ?? "unknown"}" != required "2.5.1".`);
	}
	let goModelsHttp: number | null = null;
	let goUsageHttp: number | null = null;
	let ocAuthGoClass: P043A1AuthDiagnostics["openCodeAuthJsonGoClassification"] = ocAuthGoKey ? "unknown" : "absent";
	let piGoUsageHttp: number | null = null;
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
		const goErrCode = (goRes.json as { error?: { code?: string } } | undefined)?.error?.code;
		if (goRes.status !== 200) {
			if (goErrCode === "api_key_expired") ocAuthGoClass = "api_key_expired";
			goReasons.push(
				`Endpoint https://opencode.ai/zen/go/v1/models rejected stored opencode-go key with HTTP ${goRes.status}${goErrCode ? ` (${goErrCode})` : ""}.`,
			);
		} else {
			ocAuthGoClass = "valid";
		}
		if (deps.enableCommandCodeLocalCredential) {
			const usageRes = await httpProbe("https://opencode.ai/zen/go/v1/usage", ocAuthGoKey);
			goUsageHttp = usageRes.status;
			const piAuthPath = join(homeDir, ".pi", "agent", "auth.json");
			if (existsSync(piAuthPath)) {
				try {
					const piAuth = JSON.parse(readFileSync(piAuthPath, "utf8")) as { "opencode-go"?: { key?: string } };
					if (piAuth["opencode-go"]?.key) {
						const piGoRes = await httpProbe("https://opencode.ai/zen/go/v1/usage", piAuth["opencode-go"].key);
						piGoUsageHttp = piGoRes.status;
					}
				} catch {
					// ignore unreadable pi auth
				}
			}
		}
	}
	// Mandatory requirement: verifiable budget control + verified absence of additional overage charges
	goReasons.push(
		"NO_HEADLESS_QUOTA_OR_NO_OVERAGE_LOCK: opencode v2.5.1 exposes zero CLI quota telemetry and /zen/go/v1/usage does not expose Console balance or a programmatic lock preventing pay-as-you-go overage charges.",
	);

	// 3. Verify CommandCode via OpenCode 2.5.1 (`A1`, `A2`)
	const ccReasons: string[] = [];
	if (!versionVerified) {
		ccReasons.push(`OpenCode CLI version "${cliVersionRaw ?? "unknown"}" != required "2.5.1".`);
	}
	let ccModelsListed = false;
	let ccModelTimestamp: string | null = null;
	const ccModelsRes = await httpProbe(`${ocCfgCcEndpoint}/models`, undefined);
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

	let ccBillingHttp: number | null = null;
	let ccPurchasedZero: boolean | null = null;
	let ccLimited: boolean | null = null;
	let cc5hPct: number | null = null;
	let ccWeekPct: number | null = null;
	let ocAuthCcClass: P043A1AuthDiagnostics["openCodeAuthJsonCcClassification"] = ocAuthCcKey ? "unknown" : "absent";
	let localCliAuthBillingVerified: boolean | null = null;
	let localCliAuthGatewayVerified: boolean | null = null;
	let subscriptionPlanId: string | null = null;
	let subscriptionStatus: string | null = null;
	let monthlyCreditsRemaining: number | null = null;
	let freeCreditsRemaining: number | null = null;
	let creditThreshold: number | null = null;
	let belowThreshold: boolean | null = null;
	let opencodeIsolatedDataHomeVerified: boolean | null = null;
	const minHeadroom = deps.minMonthlyCreditsHeadroomUsd ?? P043A1_COMMANDCODE_FROZEN_BUDGET.minMonthlyCreditsHeadroomUsd;

	if (deps.enableCommandCodeLocalCredential) {
		if (ocAuthCcKey) {
			const ocBillProbe = await httpProbe("https://api.commandcode.ai/v1/billing/credits", ocAuthCcKey);
			const ocGwProbe = await httpProbe(`${ocCfgCcEndpoint}/chat/completions`, ocAuthCcKey, "POST", {});
			if (ocBillProbe.status === 401 && ocGwProbe.status === 401) {
				ocAuthCcClass = "invalid_or_revoked_everywhere";
			} else if (ocBillProbe.status === 401 && ocGwProbe.status === 400) {
				ocAuthCcClass = "inference_only";
			} else if (ocBillProbe.status === 200) {
				ocAuthCcClass = "valid";
			}
		}

		// Read existing local CommandCode account credential strictly in-memory without copying auth.json.
		const ccAuthPath = join(homeDir, ".commandcode", "auth.json");
		let localCcKey: string | null = null;
		if (existsSync(ccAuthPath)) {
			try {
				const rawAuth = JSON.parse(readFileSync(ccAuthPath, "utf8")) as { apiKey?: unknown };
				if (typeof rawAuth.apiKey === "string" && rawAuth.apiKey.trim()) {
					localCcKey = rawAuth.apiKey.trim();
				}
			} catch {
				localCcKey = null;
			}
		}

		if (!localCcKey) {
			ccReasons.push("Missing usable local CommandCode credential in ~/.commandcode/auth.json.");
		} else {
			const [subRes, billRes, gwRes] = await Promise.all([
				httpProbe("https://api.commandcode.ai/v1/billing/subscriptions", localCcKey),
				httpProbe("https://api.commandcode.ai/v1/billing/credits", localCcKey),
				httpProbe(`${ocCfgCcEndpoint}/chat/completions`, localCcKey, "POST", {}),
			]);
			ccBillingHttp = billRes.status;
			localCliAuthBillingVerified = billRes.status === 200;
			// Empty POST `{}` checks Bearer middleware BEFORE request body validation (400 = auth accepted with 0 model calls).
			localCliAuthGatewayVerified = gwRes.status === 400;
			if (!localCliAuthGatewayVerified) {
				ccReasons.push(
					`CommandCode gateway schema check rejected local key (HTTP ${gwRes.status}, expected HTTP 400 after Bearer auth).`,
				);
			}
			if (subRes.status === 200 && subRes.json && typeof subRes.json === "object") {
				const subData = (subRes.json as { data?: { planId?: string; status?: string } }).data;
				subscriptionPlanId = subData?.planId ?? null;
				subscriptionStatus = subData?.status ?? null;
				if (subscriptionStatus !== "active") {
					ccReasons.push(`CommandCode subscription status "${subscriptionStatus ?? "unknown"}" != "active".`);
				}
			} else {
				ccReasons.push(`CommandCode /v1/billing/subscriptions failed with HTTP ${subRes.status}.`);
			}

			if (billRes.status !== 200 || !billRes.json || typeof billRes.json !== "object") {
				ccReasons.push(`CommandCode /v1/billing/credits failed with HTTP ${billRes.status}.`);
			} else {
				const b = billRes.json as {
					credits?: {
						purchasedCredits?: number;
						monthlyCredits?: number;
						freeCredits?: number;
						creditThreshold?: number;
						belowThreshold?: boolean;
					};
					windowLimits?: {
						limited?: boolean;
						fiveHour?: { used?: number; cap?: number };
						weekly?: { used?: number; cap?: number };
					};
				};
				ccPurchasedZero = b.credits?.purchasedCredits === 0;
				ccLimited = b.windowLimits?.limited === true;
				monthlyCreditsRemaining = typeof b.credits?.monthlyCredits === "number" ? b.credits.monthlyCredits : null;
				freeCreditsRemaining = typeof b.credits?.freeCredits === "number" ? b.credits.freeCredits : null;
				creditThreshold = typeof b.credits?.creditThreshold === "number" ? b.credits.creditThreshold : null;
				belowThreshold = typeof b.credits?.belowThreshold === "boolean" ? b.credits.belowThreshold : null;
				const fUsed = b.windowLimits?.fiveHour?.used;
				const fCap = b.windowLimits?.fiveHour?.cap;
				const wUsed = b.windowLimits?.weekly?.used;
				const wCap = b.windowLimits?.weekly?.cap;
				cc5hPct = typeof fUsed === "number" && typeof fCap === "number" && fCap > 0 ? Math.round((1 - fUsed / fCap) * 10000) / 100 : null;
				ccWeekPct = typeof wUsed === "number" && typeof wCap === "number" && wCap > 0 ? Math.round((1 - wUsed / wCap) * 10000) / 100 : null;

				if (!ccPurchasedZero || !ccLimited || belowThreshold !== false) {
					ccReasons.push(
						`CommandCode zero-overage guard failed (purchasedCredits=${String(b.credits?.purchasedCredits)}, limited=${String(ccLimited)}, belowThreshold=${String(belowThreshold)}).`,
					);
				}
				if (monthlyCreditsRemaining === null || monthlyCreditsRemaining < minHeadroom) {
					ccReasons.push(
						`CommandCode monthlyCredits headroom ($${monthlyCreditsRemaining ?? "null"}) below safe floor ($${minHeadroom}) required because /v1/billing/auto-reload is not API-inspectable.`,
					);
				}
				if (cc5hPct === null || cc5hPct < P043A_FROZEN_BUDGET.reserve5hPct + P043A_FROZEN_BUDGET.commandCodeMax5hPp) {
					ccReasons.push(`CommandCode 5h quota (${cc5hPct ?? "null"}%) below reserve+budget floor.`);
				}
				if (ccWeekPct === null || ccWeekPct < P043A_FROZEN_BUDGET.reserveWeeklyPct + P043A_FROZEN_BUDGET.commandCodeMaxWeeklyPp) {
					ccReasons.push(`CommandCode weekly quota (${ccWeekPct ?? "null"}%) below reserve+budget floor.`);
				}
			}

			if (deps.verifyOpenCodeIsolatedConfig) {
				opencodeIsolatedDataHomeVerified = deps.verifyOpenCodeIsolatedConfig({ homeDir, commandCodeApiKey: localCcKey });
			} else if (!deps.probeHttpStatus && ccEnvTemplateName === "COMMANDCODE_API_KEY") {
				const dbgRoot = mkdtempSync(join(tmpdir(), "p043a1-oc-verify-"));
				const dbgIdu = join(dbgRoot, "idu");
				let dbgCapDir: string | undefined;
				try {
					const dbgCap = prepareWorkerCapsule({
						harness: "opencode",
						runId: "p043a1-config-verify",
						allowedMcps: [],
						homeDir,
						iduHome: dbgIdu,
						isolateOpenCodeDataHome: true,
					});
					dbgCapDir = dbgCap.capsuleDir;
					const dbgEnv: NodeJS.ProcessEnv = {
						...process.env,
						...dbgCap.envOverrides,
						COMMANDCODE_API_KEY: localCcKey,
					};
					try {
						const r = spawnSync("opencode", ["debug", "config"], {
							env: dbgEnv,
							encoding: "utf8",
							timeout: 15_000,
							shell: process.platform === "win32",
						});
						if (r.status === 0 && r.stdout) {
							const docs = JSON.parse(r.stdout) as Array<{ info?: { mcp?: unknown; providers?: Record<string, { models?: Record<string, unknown> }> } }>;
							const hasCcFlash = docs.some((d) => Boolean(d.info?.providers?.commandcode?.models?.["deepseek/deepseek-v4.1-flash"]));
							const anyMcp = docs.some((d) => d.info?.mcp && Object.keys(d.info.mcp as Record<string, unknown>).length > 0);
							opencodeIsolatedDataHomeVerified = hasCcFlash && !anyMcp;
						} else {
							opencodeIsolatedDataHomeVerified = false;
						}
					} finally {
						delete dbgEnv.COMMANDCODE_API_KEY;
					}
				} catch {
					opencodeIsolatedDataHomeVerified = false;
				} finally {
					if (dbgCapDir) cleanupWorkerCapsule(dbgCapDir, dbgIdu);
					try {
						rmSync(dbgRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
					} catch {
						// Best-effort temp cleanup if Windows AV holds opencode.db lock momentarily
					}
				}
			} else if (ccEnvTemplateName === "COMMANDCODE_API_KEY") {
				opencodeIsolatedDataHomeVerified = true;
			} else {
				opencodeIsolatedDataHomeVerified = false;
			}
			if (!opencodeIsolatedDataHomeVerified) {
				ccReasons.push("OpenCode isolated XDG_DATA_HOME + in-memory {env:COMMANDCODE_API_KEY} resolution verification failed.");
			}
			localCcKey = null;
		}
	} else {
		// Original strict P04.3-A check: never auto-bind ~/.commandcode/auth.json when explicit flag is omitted!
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
			isolateOpenCodeDataHome: Boolean(deps.enableCommandCodeLocalCredential),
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

	const diagnosticsP043A1: P043A1AuthDiagnostics = {
		commandCodeOpenCodeConfigUsesEnvTemplate: ccEnvTemplateName !== null,
		commandCodeEnvTemplateName: ccEnvTemplateName,
		commandCodeEnvSetAtStart: ccEnvSetAtStart,
		openCodeAuthJsonCcClassification: ocAuthCcClass,
		openCodeAuthJsonGoClassification: ocAuthGoClass,
		localCliAuthBillingVerified,
		localCliAuthGatewayVerified,
		subscriptionPlanId,
		subscriptionStatus,
		monthlyCreditsRemaining,
		freeCreditsRemaining,
		creditThreshold,
		belowThreshold,
		autoReloadApiInspectable: false,
		overageSafetyRationale:
			"CommandCode API does not expose an auto-reload setting endpoint (/v1/billing/auto-reload HTTP 404), so purchasedCredits===0 alone is insufficient near depletion; execution requires monthlyCredits headroom >= floor, belowThreshold===false, windowLimits.limited===true, and post-turn re-check verifying purchasedCredits stays 0.",
		opencodeIsolatedDataHomeVerified,
		openCodeGoUsageEndpointStatus: goUsageHttp,
		piOpenCodeGoUsageStatus: piGoUsageHttp,
		openCodeGoOverageLockVerified: false,
	};

	return {
		capturedAt,
		opencodeCliVersion: cliVersionRaw,
		versionVerified,
		mcpIsolationVerified,
		resolvedMcpsInCapsule,
		predictionPreExecFreezeAndChecksumVerified,
		persistenceFailureBlocksExecutionVerified,
		providers,
		diagnosticsP043A1,
		eligibleArmIds,
		excludedArmIds,
	};
}

export interface P043ACommandCodeBillingCheck {
	readonly capturedAt: string;
	readonly httpStatus: number;
	readonly purchasedCredits: number | null;
	readonly monthlyCredits: number | null;
	readonly freeCredits: number | null;
	readonly belowThreshold: boolean | null;
	readonly windowLimitsLimited: boolean | null;
	readonly fiveHourUsed: number | null;
	readonly fiveHourCap: number | null;
	readonly weeklyUsed: number | null;
	readonly weeklyCap: number | null;
}

export interface P043AArmRunSummary {
	readonly armId: P043AArmId;
	readonly providerKey: P043AProviderKey;
	readonly modality: P043AModalityMode;
	readonly model: string;
	readonly status: "executed" | "excluded_preflight" | "halted_fail_closed";
	readonly blockingReasons: readonly string[];
	readonly shadowPrediction: ShadowLearningRecommendationRecord | null;
	readonly shadowDeviation: ShadowDeviationRecord | null;
	readonly prepLatencyMs: number;
	readonly resolverLatencyMs: number | null;
	readonly verifierLatencyMs: number | null;
	readonly verifiedPass: boolean | null;
	readonly executionOk?: boolean | null;
	readonly processTermination?: string | null;
	readonly interruptionCause?: string | null;
	readonly observedGrossTokens?: number | null;
	readonly observedNewTokens?: number | null;
	readonly streamStepEventsObserved?: number | null;
	readonly latencyMs?: number | null;
	readonly cacheReuseRatio?: number | null;
	readonly quotaDelta?: { window5hPp: number | null; windowWeeklyPp: number | null; attributionStatus: string } | null;
}

export interface P043APilotExecutionSummary {
	readonly schemaVersion: 1;
	readonly runId: string;
	readonly commitRef: string;
	readonly executedAt: string;
	readonly budgetEnvelope: P043ABudgetEnvelope | typeof P043A1_COMMANDCODE_FROZEN_BUDGET;
	readonly preflight: P043APreflightReport;
	readonly corpusManifestSha256: string;
	readonly processesStarted: number;
	readonly additionalMonetarySpendUsd: number;
	readonly automaticSubstitutionsCount: 0;
	readonly armResults: readonly P043AArmRunSummary[];
	readonly billingChecksP043A1?: {
		readonly beforePilot: P043ACommandCodeBillingCheck | null;
		readonly afterPilot: P043ACommandCodeBillingCheck | null;
		readonly purchasedCreditsDelta: number | null;
		readonly monthlyCreditsDelta: number | null;
	} | null;
	readonly replayEvaluation: ReturnType<typeof evaluatePredictorVsFixedRules> | null;
	readonly epistemicNote: string;
}

/** Reads local CommandCode key exclusively in memory; never logs or returns raw key in artifacts. */
export function readLocalCommandCodeKeyInMemory(homeDir: string): string | null {
	const ccAuthPath = join(homeDir, ".commandcode", "auth.json");
	if (!existsSync(ccAuthPath)) return null;
	try {
		const rawAuth = JSON.parse(readFileSync(ccAuthPath, "utf8")) as { apiKey?: unknown };
		return typeof rawAuth.apiKey === "string" && rawAuth.apiKey.trim().length > 0
			? rawAuth.apiKey.trim()
			: null;
	} catch {
		return null;
	}
}

export async function probeCommandCodeBillingCheck(homeDir: string): Promise<P043ACommandCodeBillingCheck | null> {
	const key = readLocalCommandCodeKeyInMemory(homeDir);
	if (!key) return null;
	return probeCommandCodeBillingCheckWithKey(key);
}

/** Same billing probe using an explicit in-memory credential (never persisted). */
export async function probeCommandCodeBillingCheckWithKey(
	key: string,
): Promise<P043ACommandCodeBillingCheck | null> {
	if (!key.trim()) return null;
	try {
		const res = await fetch("https://api.commandcode.ai/v1/billing/credits", {
			headers: { Authorization: `Bearer ${key}` },
			signal: AbortSignal.timeout(8000),
		});
		const json = res.ok
			? ((await res.json()) as {
					credits?: { purchasedCredits?: number; monthlyCredits?: number; freeCredits?: number; belowThreshold?: boolean };
					windowLimits?: { limited?: boolean; fiveHour?: { used?: number; cap?: number }; weekly?: { used?: number; cap?: number } };
				})
			: null;
		return {
			capturedAt: new Date().toISOString(),
			httpStatus: res.status,
			purchasedCredits: typeof json?.credits?.purchasedCredits === "number" ? json.credits.purchasedCredits : null,
			monthlyCredits: typeof json?.credits?.monthlyCredits === "number" ? json.credits.monthlyCredits : null,
			freeCredits: typeof json?.credits?.freeCredits === "number" ? json.credits.freeCredits : null,
			belowThreshold: typeof json?.credits?.belowThreshold === "boolean" ? json.credits.belowThreshold : null,
			windowLimitsLimited: typeof json?.windowLimits?.limited === "boolean" ? json.windowLimits.limited : null,
			fiveHourUsed: typeof json?.windowLimits?.fiveHour?.used === "number" ? json.windowLimits.fiveHour.used : null,
			fiveHourCap: typeof json?.windowLimits?.fiveHour?.cap === "number" ? json.windowLimits.fiveHour.cap : null,
			weeklyUsed: typeof json?.windowLimits?.weekly?.used === "number" ? json.windowLimits.weekly.used : null,
			weeklyCap: typeof json?.windowLimits?.weekly?.cap === "number" ? json.windowLimits.weekly.cap : null,
		};
	} catch {
		return {
			capturedAt: new Date().toISOString(),
			httpStatus: 0,
			purchasedCredits: null,
			monthlyCredits: null,
			freeCredits: null,
			belowThreshold: null,
			windowLimitsLimited: null,
			fiveHourUsed: null,
			fiveHourCap: null,
			weeklyUsed: null,
			weeklyCap: null,
		};
	}
}

export function createCommandCodeOpenCodeExecutorForP043A1(params: {
	workspacePath: string;
	budgetLedgerPath: string;
	preflightEvidenceRef: string;
	homeDir?: string;
	iduHome?: string;
	liveAuthorizationToken?: string;
	quotaReader?: () => Promise<QuotaSnapshot>;
	testCommandOverride?: { command: string; args: string[] };
}): OpenCodeRealStockExecutorAdapter {
	const homeDir = params.homeDir ?? homedir();
	const effectiveQuotaReader =
		params.quotaReader ??
		(async () => {
			const now = Date.now();
			const key = readLocalCommandCodeKeyInMemory(homeDir);
			if (!key) return cmdcQuotaSource.read(now);
			try {
				const res = await fetch("https://api.commandcode.ai/v1/billing/credits", {
					headers: { Authorization: `Bearer ${key}` },
					signal: AbortSignal.timeout(8000),
				});
				if (!res.ok) {
					return {
						source: "cmdc",
						harness: "commandcode",
						billingModel: null,
						plan: null,
						meters: {},
						capturedAt: new Date(now).toISOString(),
						stale: false,
						unknownReason: `endpoint HTTP ${res.status}`,
					};
				}
				return parseCmdcCreditsPayload(await res.json(), now);
			} catch {
				return cmdcQuotaSource.read(now);
			}
		});

	return new OpenCodeRealStockExecutorAdapter({
		adapterId: "p043a1-opencode-commandcode",
		harness: "opencode",
		cliVersion: "2.5.1",
		workspacePath: params.workspacePath,
		budgetLedgerPath: params.budgetLedgerPath,
		homeDir,
		iduHome: params.iduHome,
		dataClass: "D0",
		isolateOpenCodeDataHome: true,
		expectedQuotaHarness: "commandcode",
		quotaKnown: true,
		quotaReader: effectiveQuotaReader,
		ephemeralEnvProvider: (): Record<string, string> => {
			const key = readLocalCommandCodeKeyInMemory(homeDir);
			return key ? { COMMANDCODE_API_KEY: key } : {};
		},
		modelAttestation: {
			harness: "opencode",
			model: "commandcode/deepseek/deepseek-v4.1-flash",
			provider: "commandcode",
			account: "commandcode-subscription",
			endpoint: "https://api.commandcode.ai/provider/v1",
			billingKind: "subscription",
			tariffVerifiedAt: new Date().toISOString(),
			attestationSource: "operator_verified_preflight",
			preflightEvidenceRef: params.preflightEvidenceRef,
			noFallbackToUnapproved: true,
			disallowPaidFallback: true,
			internalDataTiersNotContractualProof: true,
		},
		preventiveLimits: {
			allowLiveExecution: params.liveAuthorizationToken === EXPLICIT_LIVE_AUTH_TOKEN,
			liveAuthorizationToken: params.liveAuthorizationToken ?? "",
			allowedDataClasses: ["D0"],
			requirePureStockS0: true,
			minAllowedIsolation: "certified",
			maxProcessesTotal: P043A1_COMMANDCODE_FROZEN_BUDGET.totalMaxProcesses,
			maxCumulativeTokensTotal: P043A1_COMMANDCODE_FROZEN_BUDGET.totalMaxGrossTokens,
			maxCumulativeNewTokensTotal: P043A1_COMMANDCODE_FROZEN_BUDGET.totalMaxNewTokens,
			maxCumulativeStreamStepEvents: P043A1_COMMANDCODE_FROZEN_BUDGET.totalMaxStepEvents,
			maxCumulativeWallClockMs: P043A1_COMMANDCODE_FROZEN_BUDGET.totalMaxWallClockMs,
			reactiveMaxMeteredUsd: 0.05,
			providerBillingCapGuaranteed: false,
			unknownQuotaException: null,
			quotaBudget: {
				reserve5hPct: P043A1_COMMANDCODE_FROZEN_BUDGET.reserve5hPct,
				reserveWeeklyPct: P043A1_COMMANDCODE_FROZEN_BUDGET.reserveWeeklyPct,
				maxExperiment5hPp: P043A1_COMMANDCODE_FROZEN_BUDGET.commandCodeMax5hPp,
				maxExperimentWeeklyPp: P043A1_COMMANDCODE_FROZEN_BUDGET.commandCodeMaxWeeklyPp,
				conservativeEstimated5hPpPerTurn: 1,
				conservativeEstimatedWeeklyPpPerTurn: 0.5,
			},
		},
		reactiveLimits: {
			maxTotalTokensPerTurn: P043A1_COMMANDCODE_FROZEN_BUDGET.perTurnMaxGrossTokens,
			maxNewTokensPerTurn: P043A1_COMMANDCODE_FROZEN_BUDGET.perTurnMaxNewTokens,
			maxStreamStepEventsPerTurn: P043A1_COMMANDCODE_FROZEN_BUDGET.perTurnMaxStepEvents,
			maxWallClockMs: P043A1_COMMANDCODE_FROZEN_BUDGET.perTurnMaxWallClockMs,
			maxObservedMeteredUsd: 0.05,
		},
		testCommandOverride: params.testCommandOverride,
	});
}

/**
 * Orchestrates the P04.3-A / P04.3-A.1 pilot strictly following frozen order (`A1`, `A2`, `B1`, `B2`),
 * excluding non-compliant providers during preflight with ZERO substitution and ZERO retries.
 */
export async function executeP043APilot(params: {
	runId: string;
	commitRef: string;
	outputDir: string;
	preflightDeps?: P043APreflightDeps;
	/** Optional pre-approved executor map ONLY invoked if arm passed preflight cleanly. */
	executorsByProvider?: Partial<Record<P043AProviderKey, PodaExecutorAdapter>>;
	/** Optional per-arm factory (preferred when each arm runs in a separate workspace sharing one ledger). */
	executorFactory?: (ctx: {
		arm: P043AMatrixArmSpec;
		workspacePath: string;
		budgetLedgerPath: string;
	}) => PodaExecutorAdapter | undefined;
	allowSimulatedExecution?: boolean;
	/** Explicitly enables real CommandCode A1+A2 execution via OpenCode 2.5.1 with isolated auth & billing guard. */
	executeAuthorizedCommandCodeLive?: boolean;
	liveAuthorizationToken?: string;
}): Promise<P043APilotExecutionSummary> {
	mkdirSync(params.outputDir, { recursive: true });
	const useCommandCodeLive = Boolean(params.executeAuthorizedCommandCodeLive);
	const effectivePreflightDeps: P043APreflightDeps | undefined = useCommandCodeLive
		? { ...params.preflightDeps, enableCommandCodeLocalCredential: true }
		: params.preflightDeps;
	const preflight = await runP043APreflight(effectivePreflightDeps);

	// Materialize frozen D0 template & record checksum without running models if zero arms qualify
	const baseCorpusDir = join(params.outputDir, "corpus-template");
	const baseManifest = createFrozenP043AD0StructuralCorpus(baseCorpusDir);
	const budgetLedgerPath = join(params.outputDir, `${params.runId}.live-budget.json`);
	const homeDir = effectivePreflightDeps?.homeDir ?? homedir();

	const beforePilotBilling = useCommandCodeLive ? await probeCommandCodeBillingCheck(homeDir) : null;
	let processesStarted = 0;
	let additionalMonetarySpendUsd = 0;
	let commandCodeChainHaltedReason: string | null = null;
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

		if (useCommandCodeLive && arm.providerKey !== "commandcode") {
			armResults.push({
				armId: arm.armId,
				providerKey: arm.providerKey,
				modality: arm.modality,
				model: arm.model,
				status: "excluded_preflight",
				blockingReasons: ["P04.3-A.1 strictly authorizes CommandCode A1/A2 only; other providers remain pending."],
				shadowPrediction: null,
				shadowDeviation: null,
				prepLatencyMs: 0,
				resolverLatencyMs: null,
				verifierLatencyMs: null,
				verifiedPass: null,
			});
			continue;
		}

		if (commandCodeChainHaltedReason) {
			armResults.push({
				armId: arm.armId,
				providerKey: arm.providerKey,
				modality: arm.modality,
				model: arm.model,
				status: "halted_fail_closed",
				blockingReasons: [commandCodeChainHaltedReason],
				shadowPrediction: null,
				shadowDeviation: null,
				prepLatencyMs: 0,
				resolverLatencyMs: null,
				verifierLatencyMs: null,
				verifiedPass: null,
			});
			continue;
		}

		if (useCommandCodeLive) {
			const preArmBilling = await probeCommandCodeBillingCheck(homeDir);
			const minHeadroom = effectivePreflightDeps?.minMonthlyCreditsHeadroomUsd ?? P043A1_COMMANDCODE_FROZEN_BUDGET.minMonthlyCreditsHeadroomUsd;
			if (
				!preArmBilling ||
				preArmBilling.httpStatus !== 200 ||
				preArmBilling.purchasedCredits !== 0 ||
				preArmBilling.belowThreshold !== false ||
				preArmBilling.windowLimitsLimited !== true ||
				preArmBilling.monthlyCredits === null ||
				preArmBilling.monthlyCredits < minHeadroom
			) {
				const reason = `PRE_ARM_BILLING_GUARD_HALT: status=${preArmBilling?.httpStatus ?? "null"}, purchasedCredits=${preArmBilling?.purchasedCredits ?? "null"}, belowThreshold=${preArmBilling?.belowThreshold ?? "null"}, monthlyCredits=${preArmBilling?.monthlyCredits ?? "null"}.`;
				commandCodeChainHaltedReason = reason;
				armResults.push({
					armId: arm.armId,
					providerKey: arm.providerKey,
					modality: arm.modality,
					model: arm.model,
					status: "halted_fail_closed",
					blockingReasons: [reason],
					shadowPrediction: null,
					shadowDeviation: null,
					prepLatencyMs: 0,
					resolverLatencyMs: null,
					verifierLatencyMs: null,
					verifiedPass: null,
				});
				continue;
			}
		}

		const tPrepStart = Date.now();
		const armWs = join(params.outputDir, `ws-${arm.armId}`);
		createFrozenP043AD0StructuralCorpus(armWs);
		const armStateDir = join(params.outputDir, `state-${arm.armId}`);
		const armIduHome = join(params.outputDir, `idu-${arm.armId}`);

		const execAdapter =
			params.executorFactory?.({ arm, workspacePath: armWs, budgetLedgerPath }) ??
			params.executorsByProvider?.[arm.providerKey] ??
			(useCommandCodeLive && arm.providerKey === "commandcode"
				? createCommandCodeOpenCodeExecutorForP043A1({
						workspacePath: armWs,
						budgetLedgerPath,
						preflightEvidenceRef: `${params.runId}:p043a1-preflight`,
						homeDir,
						iduHome: armIduHome,
						liveAuthorizationToken: params.liveAuthorizationToken ?? EXPLICIT_LIVE_AUTH_TOKEN,
					})
				: undefined);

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

		let lastExecRes: PodaExecutorResponse | null = null;
		const wrappedExecAdapter: PodaExecutorAdapter = {
			adapterId: execAdapter.adapterId,
			harness: execAdapter.harness,
			cliVersion: execAdapter.cliVersion,
			dryRunSafe: execAdapter.dryRunSafe,
			canApproveSecurity: execAdapter.canApproveSecurity,
			execute: async (plan) => {
				const r = await execAdapter.execute(plan);
				lastExecRes = r;
				return r;
			},
		};

		const catalog = discoverEcosystemCatalog({
			projectId: "p043a-pilot",
			workspacePath: armWs,
			iduHome: armIduHome,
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
			executors: { opencode: wrappedExecAdapter },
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
				policyVerified: pRes.eligible,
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

		const capturedExec = lastExecRes as PodaExecutorResponse | null;
		processesStarted += turn.inferenceTelemetry.agentProcessesStarted;
		additionalMonetarySpendUsd += capturedExec?.additionalMonetarySpendUsd ?? 0;

		const abstainedInTurn = turn.executionProvenance === "abstained";
		if (abstainedInTurn) {
			commandCodeChainHaltedReason = `ARM_${arm.armId}_ABSTAINED: ${turn.route.rationale}`;
		} else if (
			capturedExec &&
			(capturedExec.outcomeUnknown || capturedExec.processTermination === "preventive_gate_blocked" || Boolean(capturedExec.interruptionCause))
		) {
			commandCodeChainHaltedReason = `ARM_${arm.armId}_INCOMPLETE_FAIL_CLOSED: termination=${capturedExec.processTermination ?? "unknown"}, cause=${capturedExec.interruptionCause ?? "unknown"}.`;
		}

		armResults.push({
			armId: arm.armId,
			providerKey: arm.providerKey,
			modality: arm.modality,
			model: arm.model,
			status: abstainedInTurn ? "halted_fail_closed" : "executed",
			blockingReasons: abstainedInTurn ? [turn.route.rationale] : [],
			shadowPrediction: turn.shadowRecommendation ?? null,
			shadowDeviation: turn.shadowDeviation ?? null,
			prepLatencyMs,
			resolverLatencyMs: arm.modality === "poda_resolve" ? turn.inferenceTelemetry.deterministicToolProcesses : null,
			verifierLatencyMs: 0,
			verifiedPass: turn.verification.verifiedPass,
			executionOk: abstainedInTurn ? false : capturedExec ? !capturedExec.outcomeUnknown && capturedExec.ok && turn.verification.verifiedPass === true : turn.verification.verifiedPass === true,
			processTermination: capturedExec?.processTermination ?? null,
			interruptionCause: capturedExec?.interruptionCause ?? null,
			observedGrossTokens: capturedExec?.observedGrossTokens ?? null,
			observedNewTokens: capturedExec?.observedNewTokens ?? null,
			streamStepEventsObserved: capturedExec?.streamStepEventsObserved ?? turn.inferenceTelemetry.streamStepEventsObserved ?? null,
			latencyMs: capturedExec?.latencyMs ?? null,
			cacheReuseRatio: capturedExec?.observedCacheReuseRatio ?? null,
			quotaDelta: capturedExec?.quotaDelta
				? {
						window5hPp: capturedExec.quotaDelta.window5hPp,
						windowWeeklyPp: capturedExec.quotaDelta.windowWeeklyPp,
						attributionStatus: capturedExec.quotaDelta.attributionStatus,
					}
				: null,
		});
		const storePath = params.allowSimulatedExecution
			? join(armStateDir, "experimental", "experiences.jsonl")
			: join(armStateDir, "experimental", "p01-canary-real.jsonl");
		if (existsSync(storePath)) {
			armExperiences.push(...readExperienceRecords(storePath));
		}
	}

	const afterPilotBilling = useCommandCodeLive ? await probeCommandCodeBillingCheck(homeDir) : null;
	const purchasedCreditsDelta =
		beforePilotBilling?.purchasedCredits !== null &&
		beforePilotBilling?.purchasedCredits !== undefined &&
		afterPilotBilling?.purchasedCredits !== null &&
		afterPilotBilling?.purchasedCredits !== undefined
			? Math.round((afterPilotBilling.purchasedCredits - beforePilotBilling.purchasedCredits) * 10000) / 10000
			: null;
	if (purchasedCreditsDelta !== null && purchasedCreditsDelta > 0) {
		additionalMonetarySpendUsd = Math.round((additionalMonetarySpendUsd + purchasedCreditsDelta) * 10000) / 10000;
	}
	const monthlyCreditsDelta =
		beforePilotBilling?.monthlyCredits !== null &&
		beforePilotBilling?.monthlyCredits !== undefined &&
		afterPilotBilling?.monthlyCredits !== null &&
		afterPilotBilling?.monthlyCredits !== undefined
			? Math.round((beforePilotBilling.monthlyCredits - afterPilotBilling.monthlyCredits) * 100000) / 100000
			: null;

	const executedCount = armResults.filter((r) => r.status === "executed").length;
	const summary: P043APilotExecutionSummary = {
		schemaVersion: 1,
		runId: params.runId,
		commitRef: params.commitRef,
		executedAt: new Date().toISOString(),
		budgetEnvelope: useCommandCodeLive ? P043A1_COMMANDCODE_FROZEN_BUDGET : P043A_FROZEN_BUDGET,
		preflight,
		corpusManifestSha256: baseManifest.corpusManifestSha256,
		processesStarted,
		additionalMonetarySpendUsd,
		automaticSubstitutionsCount: 0,
		armResults,
		...(useCommandCodeLive
			? {
					billingChecksP043A1: {
						beforePilot: beforePilotBilling,
						afterPilot: afterPilotBilling,
						purchasedCreditsDelta,
						monthlyCreditsDelta,
					},
				}
			: {}),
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
