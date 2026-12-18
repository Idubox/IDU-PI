/**
 * PODA P00 — Minimal terminal REPL / CLI cockpit adapter (`PodaCockpitAdapter`).
 *
 * Strictly dry-run by default ($0.00, 0 real model calls, 0 global config mutations).
 * The core `PodaController` stays completely independent of this CLI cockpit so
 * Pi, the existing ANSI TUI (`src/tui.ts`), and the secure ephemeral loopback
 * Web UI (`src/ecosystem/disk/map.ts`) can plug into `PodaCockpitAdapter` later
 * without changing controller logic.
 */
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { getIduHome } from "../config-defaults.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import type { RouteCandidate } from "../routing-advisor.js";
import { DryRunPlanningExecutorAdapter } from "./adapters.js";
import { PodaController } from "./controller.js";
import {
	preparePiCockpitLaunchDescriptor,
	spawnPiCockpitProcess,
	verifyCockpitZeroGenerativeRequests,
} from "./pi-cockpit-runtime.js";
import type {
	PodaCockpitAdapter,
	PodaConversationTurn,
	PodaTurnInput,
	SubtractiveAnalysisReport,
} from "./types.js";

export class CliReplCockpitAdapter implements PodaCockpitAdapter {
	public readonly cockpitId = "poda:cli-repl";
	public readonly kind = "cli_repl" as const;

	public renderTurnResult(turn: PodaConversationTurn): string {
		const lines = [
			`[PODA P00 | conv=${turn.conversationId} | turn=${turn.turnNumber} | dryRun=${turn.dryRun}]`,
			`  dataClass:      ${turn.dataClass}`,
			`  classification: ${turn.classification.status} (adapter=${turn.classification.adapterId ?? "none"}, tier=${turn.classification.tierExecuted ?? "none"}, modelInference=${turn.classification.usedModelInference})`,
			`  route:          ${turn.route.recommendedRoute} via ${turn.route.recommendedMechanism}${turn.route.reusedSessionId ? ` [reused=${turn.route.reusedSessionId}]` : ""}`,
			`  mediation:      ${turn.mediation.mode}`,
			`  inferences:     deterministicTools=${turn.inferenceTelemetry.deterministicToolProcesses}, plannedExecutors=${turn.inferenceTelemetry.plannedExecutorRuns}, agentProcesses=${turn.inferenceTelemetry.agentProcessesStarted}, semanticClassifiers=${turn.inferenceTelemetry.semanticClassifierCalls}, l0=${turn.inferenceTelemetry.l0DeterministicClassifierCalls}, stepEvents=${turn.inferenceTelemetry.streamStepEventsObserved}, observedModelInferences=${turn.inferenceTelemetry.observedModelInferences ?? "unknown"} (${turn.inferenceTelemetry.inferenceCountSemantics})`,
			`  provenance:     ${turn.executionProvenance}`,
			`  summary:        ${turn.responseSummary}`,
		];
		if (turn.route.absenceCatchup) {
			lines.push(
				`  catchup:        delivered ${turn.route.absenceCatchup.missedEvents.length} missed workspace delta(s)`,
			);
		}
		if (turn.route.violations.length > 0) {
			lines.push(
				`  violations:     ${turn.route.violations.map((v) => v.code).join(", ")}`,
			);
		}
		return lines.join("\n");
	}

	public renderAblationReport(report: SubtractiveAnalysisReport): string {
		const lines = [
			`[PODA P00 Subtractive Analysis | conv=${report.conversationId} | episodes=${report.experienceCount} (real=${report.realObservationCount}, synthetic=${report.syntheticFixtureCount})]`,
			`  status: ${report.learningStatus} (autoEditForbidden=${report.autoEditForbidden}, realEstimatesUntouched=${report.realPerformanceEstimatesUntouched})`,
			`  note:   ${report.epistemicNote}`,
		];
		if (report.proposals.length === 0) {
			lines.push("  proposals: none");
		} else {
			for (const p of report.proposals) {
				lines.push(
					`  - [${p.componentKind}] ${p.componentName}: enabled=${p.enabledCount}, used=${p.usedCount}, unusedRate=${(p.unusedRate * 100).toFixed(1)}% (${p.confidenceGrade})`,
				);
			}
		}
		return lines.join("\n");
	}
}

export function buildDefaultDryRunCandidates(preferredHarness?: "codex" | "pi"): RouteCandidate[] {
	const baseOverhead = {
		startupMs: 0,
		startupUsdEq: 0,
		sessionSwitchUsdEq: 0,
		cacheLossUsdEq: 0,
		toolSurfaceUsdEq: 0,
		classificationUsdEq: 0,
		auditAndReviewUsdEq: 0,
		expectedReworkUsdEq: 0,
		coordinationIncludedInParentTelemetry: true,
	};
	const all: RouteCandidate[] = [
		{
			candidateId: "r0-local-direct",
			routeClass: "R0_DIRECT_TOOL",
			mechanism: "local_cli",
			label: "Local deterministic resolver (0 LLM)",
			harness: null,
			model: null,
			billingKind: "none",
			permissions: "read-only",
			capsuleIsolation: "not_applicable",
			privacy: {
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "local-os",
				effectiveAccount: null,
				effectiveEndpoint: null,
				noFallbackToUnapproved: true,
				secretSafeMechanism: false,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				quotaDeltaByAccount: {},
				latencyMs: 25,
				overhead: baseOverhead,
			},
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
		},
		{
			candidateId: "r1-codex-stock-dryrun",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			label: "Stock Codex executor (dry-run planning only)",
			harness: "codex",
			model: "dryrun-codex",
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "openai",
				effectiveAccount: "dryrun-acct",
				effectiveEndpoint: "https://dryrun.invalid/codex",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			optionalCapabilities: {
				mcps: ["unused-demo-mcp"],
			},
			economics: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.05,
				quotaDeltaByAccount: {},
				latencyMs: 3_000,
				overhead: baseOverhead,
			},
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
		},
		{
			candidateId: "r1-pi-stock-dryrun",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			label: "Stock Pi executor (dry-run planning only)",
			harness: "pi",
			model: "dryrun-pi",
			billingKind: "low_cost_api",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "dryrun-vendor",
				effectiveAccount: "dryrun-api",
				effectiveEndpoint: "https://dryrun.invalid/pi",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0.04,
				apiEquivalentUsd: 0.04,
				quotaDeltaByAccount: {},
				latencyMs: 2_500,
				overhead: baseOverhead,
			},
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
		},
	];
	if (!preferredHarness) return all;
	return all.filter((c) => c.routeClass === "R0_DIRECT_TOOL" || c.harness === preferredHarness);
}

export async function runPiCockpitCli(args: string[]): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			[
				"Usage: idu-pi poda cockpit [options]",
				"",
				"Launch experimental PODA Pi v1.10.0 interactive cockpit (isolated PI_CODING_AGENT_DIR,",
				"zero ~/.pi/agent mutations, zero provider credentials in cockpit process, $0.00 dry-run default).",
				"",
				"Options:",
				"  --conversation <id>          Conversation ID (default: poda-pi-cockpit)",
				"  --workspace <dir>            Target workspace directory (default: cwd)",
				"  --state-dir <dir>            PODA state root dir (default: <IDU_HOME>/poda)",
				"  --executor-mode <mode>       dry_run (default) | simulated_stub (offline demo)",
				"  --mode <interactive|rpc>     Pi UI mode (default: interactive)",
				"  --print-command              Print isolated pi command line without launching",
				"  --json                       Emit JSON diagnostics",
			].join("\n"),
		);
		return 0;
	}

	const getOpt = (flag: string): string | undefined => {
		const idx = args.indexOf(flag);
		return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("-") ? args[idx + 1] : undefined;
	};

	const conversationId = getOpt("--conversation") ?? "poda-pi-cockpit";
	const workspacePath = resolve(getOpt("--workspace") ?? process.cwd());
	const stateRootDir = resolve(getOpt("--state-dir") ?? join(getIduHome(), "poda"));
	const execModeRaw = getOpt("--executor-mode");
	const executorMode = execModeRaw === "simulated_stub" ? "simulated_stub" : "dry_run";
	const modeRaw = getOpt("--mode");
	const mode = modeRaw === "rpc" ? "rpc" : "interactive";
	const asJson = args.includes("--json");
	const printOnly = args.includes("--print-command");

	const descriptor = preparePiCockpitLaunchDescriptor({
		conversationId,
		workspacePath,
		stateRootDir,
		dryRun: executorMode === "dry_run",
		executorMode,
		mode,
	});

	if (printOnly) {
		if (asJson) {
			console.log(
				JSON.stringify(
					{
						reproducibleCommandLine: descriptor.reproducibleCommandLine,
						configPath: descriptor.configPath,
						extensionEntryPath: descriptor.extensionEntryPath,
						cockpitPiAgentDir: descriptor.spec.cockpitPiAgentDir,
						cockpitUiSessionDir: descriptor.spec.cockpitUiSessionDir,
						isolated: descriptor.isolationAudit.isolated,
						remainingProviderEnvKeys: descriptor.isolationAudit.remainingProviderEnvKeys,
					},
					null,
					2,
				),
			);
		} else {
			console.log(`Cockpit PI_CODING_AGENT_DIR: ${descriptor.spec.cockpitPiAgentDir}`);
			console.log(`Cockpit State Root:          ${descriptor.spec.stateRootDir}`);
			console.log(`Isolated Command:            ${descriptor.reproducibleCommandLine}`);
		}
		return 0;
	}

	const child = spawnPiCockpitProcess(descriptor, {
		stdio: mode === "rpc" ? "pipe" : "inherit",
	});
	const exitCode = await new Promise<number>((resolveExit) => {
		child.on("close", (code) => resolveExit(code ?? 1));
		child.on("error", () => resolveExit(1));
	});
	const zeroCheck = verifyCockpitZeroGenerativeRequests(
		descriptor.spec.cockpitUiSessionDir,
		descriptor.spec.cockpitPiAgentDir,
	);
	if (asJson) {
		console.log(JSON.stringify({ exitCode, zeroCheck }, null, 2));
	} else if (!zeroCheck.verifiedZeroCockpitInferences) {
		console.error(`Cockpit safety verification FAILED: ${zeroCheck.reasons.join("; ")}`);
		return 1;
	}
	return exitCode;
}

export async function runPodaCli(args: string[]): Promise<number> {
	if (args[0] === "mission") {
		const { runPodaMissionCli } = await import("./p07-5-mission-cli.js");
		return runPodaMissionCli(args.slice(1));
	}
	if (args[0] === "terminal") {
		const { runPodaTerminalCli } = await import("./terminal/app.js");
		return runPodaTerminalCli(args.slice(1));
	}
	if (args[0] === "cockpit") {
		return runPiCockpitCli(args.slice(1));
	}
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			[
				"Usage: idu-pi poda [terminal|cockpit|mission] [options]",
				"",
				"PODA P00/P05.2 external pre-launch controller and v0.1 operational mission cockpit.",
				"Subcommands:",
				"  terminal                  PODA's own screen: missions, live view, approval and keys (`--help`)",
				"  cockpit                   Launch experimental Pi interactive cockpit (`idu-pi poda cockpit --help`)",
				"  mission run|prepare|status  PODA v0.1 operational missions (`idu-pi poda mission --help`)",
				"",
				"Options:",
				"  --conversation <id>       Conversation ID (default: poda-default)",
				"  --state-dir <dir>         Isolated PODA state directory (default: <IDU_HOME>/poda)",
				"  --turn <prompt>           Execute a single dry-run turn and exit",
				"  --direct                  Mark turn as resolvable by R0 deterministic tool",
				"  --zero-optional           Force zero external classifiers, proxies, and idu_do",
				"  --status                  Print persisted operational state",
				"  --ablations               Print read-only subtractive ablation proposals",
				"  --repl                    Start minimal line-based interactive dry-run REPL",
				"  --json                    Emit JSON output",
			].join("\n"),
		);
		return 0;
	}

	const getOpt = (flag: string): string | undefined => {
		const idx = args.indexOf(flag);
		return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("-") ? args[idx + 1] : undefined;
	};

	const conversationId = getOpt("--conversation") ?? "poda-default";
	const stateRootDir = getOpt("--state-dir") ?? join(getIduHome(), "poda");
	const asJson = args.includes("--json");
	const zeroOptional = args.includes("--zero-optional");

	const controller = new PodaController({
		conversationId,
		projectId: "cli-poda-dryrun",
		workspacePath: process.cwd(),
		stateRootDir,
		dryRun: true, // Strictly dry-run in PODA P00 ($0.00, 0 real model calls).
		authority: createDefaultControlPlaneAuthority({
			projectId: "cli-poda-dryrun",
			floorDataClass: "D1",
			maxAllowedIntent: "write",
			isWorker: process.env.IDU_WORKER === "true",
		}),
		directResolvers: [
			{
				id: "dryrun:status-echo",
				description: "Deterministic local R0 check",
				intent: "read",
				idempotent: true,
				endpointPolicy: {
					name: "dryrun:status-echo",
					egress: "local_only",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveEndpoint: null,
				},
				matches: (q) => /\b(status|branch|version|check)\b/i.test(q),
				execute: async (q) => ({ dryRunDirect: true, query: q }),
			},
		],
		executors: {
			codex: new DryRunPlanningExecutorAdapter({ harness: "codex" }),
			pi: new DryRunPlanningExecutorAdapter({ harness: "pi" }),
		},
	});

	const cockpit = new CliReplCockpitAdapter();

	if (args.includes("--status")) {
		console.log(JSON.stringify(controller.getOperationalState(), null, 2));
		return 0;
	}

	if (args.includes("--ablations")) {
		const report = controller.proposeSubtractiveAblations();
		console.log(asJson ? JSON.stringify(report, null, 2) : cockpit.renderAblationReport(report));
		return 0;
	}

	let activeHarnessFilter: "codex" | "pi" | undefined;
	let activeDataClassHint: "D0" | "D1" | "D2" | "D3" | undefined;

	const makeTurnInput = (prompt: string, forceDirect = false): PodaTurnInput => {
		const isDirect = forceDirect || args.includes("--direct") || /\b(status|branch|version|check)\b/i.test(prompt);
		return {
			prompt,
			taskClass: isDirect ? "lookup" : "small_edit",
			requiresWrite: !isDirect,
			divisible: false,
			canResolveWithDirectTool: isDirect,
			requestedDataClass: activeDataClassHint,
			candidates: buildDefaultDryRunCandidates(activeHarnessFilter),
			zeroOptionalComponents: zeroOptional,
		};
	};

	const singleTurn = getOpt("--turn");
	if (singleTurn) {
		const res = await controller.handleTurn(makeTurnInput(singleTurn));
		console.log(asJson ? JSON.stringify(res, null, 2) : cockpit.renderTurnResult(res));
		return 0;
	}

	if (args.includes("--repl")) {
		console.log(
			`PODA P00 Dry-Run REPL (conv=${conversationId}, stateTurns=${controller.getOperationalState().turnCount}, activeSession=${controller.getOperationalState().activeSessionId ?? "none"}, $0.00). Commands: /harness <codex|pi|auto>, /data <D1|D2|D3>, /ablations, /status, /exit.`,
		);
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		for await (const rawLine of rl) {
			const line = rawLine.trim();
			if (!line) continue;
			if (line === "/exit" || line === "/quit") break;
			if (line === "/status") {
				const st = controller.getOperationalState();
				console.log(
					`[status] turns=${st.turnCount} stickyDataClass=${st.stickyDataClass} activeSession=${st.activeSessionId ?? "none"} sessions=${Object.keys(st.sessions).length} pendingUnknown=${st.pendingUnknownOutcomes.length}`,
				);
				continue;
			}
			if (line === "/ablations") {
				console.log(cockpit.renderAblationReport(controller.proposeSubtractiveAblations()));
				continue;
			}
			if (line.startsWith("/harness ")) {
				const target = line.slice("/harness ".length).trim().toLowerCase();
				activeHarnessFilter = target === "codex" || target === "pi" ? target : undefined;
				console.log(`[repl] harness filter set to: ${activeHarnessFilter ?? "auto"}`);
				continue;
			}
			if (line.startsWith("/data ")) {
				const d = line.slice("/data ".length).trim().toUpperCase();
				if (d === "D0" || d === "D1" || d === "D2" || d === "D3") {
					activeDataClassHint = d;
					console.log(`[repl] dataClass hint set to: ${activeDataClassHint}`);
				}
				continue;
			}
			const res = await controller.handleTurn(makeTurnInput(line));
			console.log(cockpit.renderTurnResult(res));
		}
		rl.close();
		return 0;
	}

	console.log("Pass --turn \"<prompt>\", --repl, --status, --ablations, or --help.");
	return 0;
}
