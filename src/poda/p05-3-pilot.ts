import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RouteCandidate } from "../routing-advisor.js";
import type {
	CrossExecutorHandoffCategory,
	PodaExecutorPlan,
	PodaVerifierAdapter,
	VerificationStageResult,
} from "./types.js";

/** All seven semantic handoff categories required for the predefined Pi -> Codex pilot. */
export const P053_SEMANTIC_HANDOFF_CATEGORIES: readonly CrossExecutorHandoffCategory[] = [
	"original_requirements",
	"accepted_decisions",
	"restrictions_and_policies",
	"changes_made",
	"verifications_run",
	"pending_tasks",
	"relevant_facts",
];

/** Experimental limits authorized for the offline-prepared P05.3 pilot. Not a live authorization. */
export const P053_PILOT_BUDGET = Object.freeze({
	maxWorkerProcesses: 2,
	maxCockpitInferences: 0,
	perTurnMaxGrossTokens: 400_000,
	perTurnMaxNewTokens: 80_000,
	perTurnMaxWallClockMs: 150_000,
	totalMaxGrossTokens: 800_000,
	totalMaxNewTokens: 160_000,
	totalMaxWallClockMs: 300_000,
	commandCodeMax5hPp: 5,
	commandCodeMaxWeeklyPp: 2,
	codexMax5hPp: 5,
	codexMaxWeeklyPp: 2,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	additionalMonetarySpendUsd: 0,
});

export const P053_DEFAULT_CODEX_MODEL = "gpt-6.3-astra" as const;
export const P053_DEFAULT_CODEX_EFFORT = "medium" as const;
export const P053_DEFAULT_CODEX_SERVICE_TIER = "fast" as const;

/** Deterministic workspace fingerprint for honest handoff `changes_made` (sorted relative paths -> sha256). */
export function snapshotWorkspaceFiles(rootDir: string): Record<string, string> {
	const out: Record<string, string> = {};
	let count = 0;
	const walk = (dir: string): void => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.isFile()) continue;
			count += 1;
			if (count > 2000) throw new Error("P053_WORKSPACE_SNAPSHOT_TOO_LARGE");
			const rel = relative(rootDir, full).split(sep).join("/");
			const stat = statSync(full);
			out[rel] =
				stat.size > 1_000_000
					? `size:${stat.size}`
					: createHash("sha256").update(readFileSync(full)).digest("hex");
		}
	};
	walk(rootDir);
	return out;
}

export function diffWorkspaceChangedFiles(
	before: Readonly<Record<string, string>>,
	after: Readonly<Record<string, string>>,
): string[] {
	const names = new Set([...Object.keys(before), ...Object.keys(after)]);
	return [...names].filter((name) => before[name] !== after[name]).sort();
}

/** Only serialize input into dispatch.json. Prompts enter the cockpit one at a time. */
export function p053Fixture() {
	return {
		id: "p053-d0-dispatch-v1",
		input: {
			items: [
				{ bin: "C", count: 2 },
				{ bin: "A", count: 1 },
				{ bin: "D", count: 3 },
				{ bin: "A", count: 4 },
			],
			bins: [] as string[],
		},
		turn1: "Edit only dispatch.json. Preserve items. Set bins to distinct bin IDs in first-seen order. Add no fields.",
		turn2: "Edit only dispatch.json. Keep all prior data. Add only manifest: total counts per bin in the agreed order, formatted ID:total separated by | without spaces.",
	};
}

/** Controller-side oracle: compare parsed JSON, never execute worker-controlled code. */
export function verifyP053Stage(stage: 1 | 2, actual: unknown): boolean {
	const expected = {
		items: [
			{ bin: "C", count: 2 },
			{ bin: "A", count: 1 },
			{ bin: "D", count: 3 },
			{ bin: "A", count: 4 },
		],
		bins: ["C", "A", "D"],
	};
	if (stage === 1) return isDeepStrictEqual(actual, expected);
	return stage === 2 && isDeepStrictEqual(actual, { ...expected, manifest: "C:2|A:5|D:3" });
}

/** P05.3 Codex arm candidate: existing isolated_codex_home + GPT-6.3-Astra Medium Fast. */
export function buildP053CodexCandidate(params: {
	account: string;
	provider?: string;
	endpoint?: string;
	model?: string;
}): RouteCandidate {
	return {
		candidateId: "codex-gpt-6.3-astra-isolated",
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		label: "Codex -> GPT-6.3-Astra Medium Fast (isolated_codex_home)",
		harness: "codex",
		model: params.model ?? P053_DEFAULT_CODEX_MODEL,
		billingKind: "subscription",
		permissions: "workspace",
		capsuleIsolation: "stock_with_residuals",
		privacy: {
			egress: "remote_endpoint",
			training: "unknown",
			retention: "unknown",
			policyVerified: true,
			effectiveProvider: params.provider ?? "openai-codex",
			effectiveAccount: params.account,
			effectiveEndpoint: params.endpoint ?? "https://chatgpt.com/backend-api/codex/responses",
			noFallbackToUnapproved: true,
		},
		tools: [],
		activeControls: ["sandbox", "independent_verifier"],
		economics: {
			meteredCostUsd: null,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: null,
			overhead: {
				startupMs: null,
				startupUsdEq: 0,
				sessionSwitchUsdEq: 0,
				cacheLossUsdEq: null,
				toolSurfaceUsdEq: 0,
				classificationUsdEq: 0,
				auditAndReviewUsdEq: 0,
				expectedReworkUsdEq: 0,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
	};
}

/** Deterministic, zero-inference verifier for the synthetic D0 dispatch fixture. */
export class P053DispatchVerifierAdapter implements PodaVerifierAdapter {
	public readonly verifierId = "p053-independent-deterministic-verifier";
	public readonly usesModelInference = false;

	constructor(private readonly params: { workspacePath: string }) {}

	public async verify(args: {
		taskId: string;
		routeClass: PodaExecutorPlan["routeClass"];
		changedFiles: string[];
		summary: string;
		dryRun: boolean;
	}): Promise<VerificationStageResult> {
		const match = /^p053-turn-([12])$/.exec(args.taskId);
		if (!match) {
			return {
				executed: false,
				verifierId: this.verifierId,
				verifiedPass: null,
				defectsCount: null,
				evidenceRefs: [],
				notes: [`No deterministic oracle mapped to taskId "${args.taskId}".`],
			};
		}
		const stage = Number(match[1]) as 1 | 2;
		const file = join(this.params.workspacePath, "dispatch.json");
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			return {
				executed: true,
				verifierId: this.verifierId,
				verifiedPass: false,
				defectsCount: 1,
				evidenceRefs: ["dispatch.json:missing_or_invalid_json"],
				notes: ["Workspace dispatch.json is missing or invalid JSON."],
			};
		}
		const ok = verifyP053Stage(stage, parsed);
		return {
			executed: true,
			verifierId: this.verifierId,
			verifiedPass: ok,
			defectsCount: ok ? 0 : 1,
			evidenceRefs: [`dispatch.json`, `stage-${stage}`],
			notes: [ok ? "Synthetic D0 dispatch oracle passed." : "Synthetic D0 dispatch oracle rejected output."],
		};
	}
}
