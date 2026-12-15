/**
 * PODA v0.1 — cockpit-facing mission commands.
 *
 * These commands reuse the existing `idu-pi poda` entry point. `run` is the
 * real operational path; `prepare` creates the sanitized workspace and the
 * non-executed first self-development mission; `status` reads persisted
 * evidence without launching anything.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PODA_V01_UI_DECISIONS } from "./p07-v01-transition.js";
import { buildPodaSanitizedWorkspace, describeSanitizedWorkspace } from "./p07-5-sanitized-workspace.js";
import { runPodaV01Mission, type PodaV01MissionSpec } from "./p07-5-mission-runtime.js";
import { validatePodaMissionContract } from "./poda-mission-contract.js";

function getOpt(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] && !args[index + 1].startsWith("-")
		? args[index + 1]
		: undefined;
}

function printMissionHelp(): void {
	console.log(
		[
			"Usage: idu-pi poda mission <run|prepare|status> [options]",
			"",
			"  run --mission <file> --authorize <ref> --operator <id> [--mission-root <dir>] [--json]",
			"      Execute one authorized mission through PodaController, the isolated Docker Pi",
			"      executor, the operational broker and two-phase El Pellizco verification.",
			"",
			"  prepare [--output <dir>] [--source <repo>] [--json]",
			"      Create the sanitized workspace and the non-executed first mission",
			"      poda-first-selfdev-readonly-observer. Nothing is launched.",
			"",
			"  status --dir <missionDir> [--json]",
			"      Print the persisted mission result and operator report.",
			"",
			"P07.5 is fictitious-upstream only: no real provider calls and no real credentials.",
		].join("\n"),
	);
}

function loadMissionSpec(path: string): PodaV01MissionSpec {
	const raw = JSON.parse(readFileSync(path, "utf8")) as PodaV01MissionSpec;
	if (!raw || raw.schemaVersion !== 1 || !raw.missionContract) {
		throw new Error("mission file must contain schemaVersion 1 and a missionContract");
	}
	const validation = validatePodaMissionContract(raw.missionContract);
	if (!validation.valid) {
		throw new Error(`mission contract invalid: ${validation.reasons.join("; ")}`);
	}
	return raw;
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function runMissionCommand(args: string[]): Promise<number> {
	const missionPath = getOpt(args, "--mission");
	const authorize = getOpt(args, "--authorize");
	const operator = getOpt(args, "--operator");
	const missionRoot = getOpt(args, "--mission-root");
	const asJson = args.includes("--json");
	const cancelAfter = getOpt(args, "--cancel-after-ms");
	if (!missionPath || !authorize || !operator) {
		console.error("mission run requires --mission <file> --authorize <ref> --operator <id>");
		return 2;
	}
	if (!existsSync(missionPath)) {
		console.error(`mission file not found: ${missionPath}`);
		return 2;
	}
	let spec: PodaV01MissionSpec;
	try {
		spec = loadMissionSpec(resolve(missionPath));
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 2;
	}
	if (cancelAfter) {
		const parsed = Number(cancelAfter);
		if (Number.isFinite(parsed) && parsed > 0) spec = { ...spec, cancelAfterMs: parsed };
	}
	const result = await runPodaV01Mission({
		spec,
		operatorId: operator,
		authorizationReference: authorize,
		missionRootDir: missionRoot ? resolve(missionRoot) : undefined,
	});
	if (asJson) {
		console.log(JSON.stringify(result, null, 2));
	} else if (result.status === "rejected") {
		console.log(`PODA v0.1 mission ${result.missionId}: REJECTED`);
		for (const reason of result.reasons) console.log(`  - ${reason}`);
	} else {
		console.log(result.operatorReport);
		if (result.evidencePath) console.log(`  evidence: ${result.evidencePath}`);
	}
	return result.status === "completed" ? 0 : result.status === "rejected" ? 2 : 1;
}

function buildPreparedMissionSpec(params: {
	readonly plan: Record<string, unknown>;
	readonly sanitizedOutputDir: string;
	readonly piPackageDir: string;
	readonly authorizedPaths: readonly string[];
}): PodaV01MissionSpec {
	const budget = params.plan.budget as {
		maxTurns: number;
		maxGenerativeProcesses: number;
		maxGrossTokens: number;
		maxNewTokens: number;
		maxWallClockMs: number;
		maxNativeActivityEvents: number;
		maxAdditionalUsd: number;
	};
	const acceptanceCriteria = params.plan.acceptanceCriteria as readonly string[];
	const placeholderSha = "0".repeat(40);
	const placeholderHash = "0".repeat(64);
	return {
		schemaVersion: 1,
		missionContract: {
			schemaVersion: 1,
			missionId: String(params.plan.missionId),
			objective: String(params.plan.objective),
			acceptanceCriteria,
			authorizedPaths: [...params.authorizedPaths],
			dataClass: "D0",
			budget,
			deadline: { maxWallClockMs: budget.maxWallClockMs, deadlineAt: null },
			eligibleExecutors: ["poda-pi-docker-fictitious-upstream"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: "PENDING_APPROVED_REVISION",
				approvedRevisionSha: placeholderSha,
				verifierArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
				verifierArtifactSha256: placeholderHash,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: [...params.authorizedPaths],
			},
		},
		authorization: {
			operatorId: "PENDING_OPERATOR",
			authorizationReference: "PENDING_AUTHORIZATION",
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "poda-pi-docker-fictitious-upstream",
			harness: "pi",
			provider: "poda-fake-upstream",
			model: "poda-fake-chat",
			piPackageDir: params.piPackageDir,
			piVersion: "1.10.0",
			tools: ["read", "write", "edit", "bash"],
			imageTag: "node:24",
			maxWallClockMs: 600_000,
			memoryArmId: "main",
		},
		turns: [
			{
				prompt:
					"The approved PODA observer mission plan is in the sanitized workspace. Implement only the read-only observer surface described by the protected acceptance criteria.",
			},
		],
		upstream: {
			mode: "fake_script",
			script: [
				{
					type: "message",
					text: "Prepared mission skeleton: replace this scripted response with the authorized operational transport only after separate LIVE approval.",
					usage: { input: 50, cached: 0, output: 20 },
				},
			],
			cacheSimulated: true,
		},
		verification: {
			criteria: {
				schemaVersion: 1,
				missionId: String(params.plan.missionId),
				authorizedPaths: [...params.authorizedPaths],
				forbiddenPaths: ["package.json", "tsconfig.json", "src/poda/pellizco.ts", "src/poda/poda-budget-ledger.ts"],
				requiredFiles: [],
				commands: [{ id: "node-runtime", command: "node", args: ["--version"], timeoutMs: 10_000 }],
			},
			candidateExecutor: {
				kind: "approved_revision",
				repoRoot: process.cwd(),
				approvedRevisionSha: placeholderSha,
				artifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
				artifactSha256: placeholderHash,
			},
			evaluator: {
				kind: "approved_revision",
				repoRoot: process.cwd(),
				approvedRevisionSha: placeholderSha,
				artifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
				artifactSha256: placeholderHash,
			},
		},
		workspace: { kind: "existing", sourceDir: params.sanitizedOutputDir },
		memory: {
			armId: "main",
			files: { "mission-note.txt": "PODA first mission memory arm. Observing must not consume inference.\n" },
		},
		cancelAfterMs: null,
	};
}

function prepareFirstMission(args: string[]): number {
	const outputDir = resolve(getOpt(args, "--output") ?? join(process.cwd(), "poda-first-mission"));
	const sourceRepo = resolve(getOpt(args, "--source") ?? process.cwd());
	const asJson = args.includes("--json");
	const sanitized = buildPodaSanitizedWorkspace({
		sourceRepoRoot: sourceRepo,
		outputDir: join(outputDir, "workspace"),
	});
	const planFile = join(outputDir, "poda-first-selfdev-readonly-observer.plan.json");
	const missionFile = join(outputDir, "poda-first-selfdev-readonly-observer.mission.json");
	const plan = {
		schemaVersion: 1,
		missionId: "poda-first-selfdev-readonly-observer",
		status: sanitized.valid ? "prepared_pending_operator_authorization" : "blocked_by_sanitization",
		objective:
			"Develop PODA's own read-only observability interface (Gentle Shell aesthetic, collapsible side cards, accumulated cost, per-executor live observation) without changing PODA policy, verifier or budget.",
		acceptanceCriteria: [
			"Build succeeds in the sanitized derived workspace.",
			"Focused observer tests pass.",
			"Protected repository gates required by the approved policy pass.",
			"The observer is read-only: observing consumes no inference, alters no context and interrupts no session.",
			"No file outside the authorized observer surface changes.",
		],
		authorizedPaths: ["src/poda/observer/**"],
		dataClass: sanitized.derivedDataClass,
		budget: {
			maxTurns: 8,
			maxGenerativeProcesses: 8,
			maxGrossTokens: 400_000,
			maxNewTokens: 80_000,
			maxWallClockMs: 900_000,
			maxNativeActivityEvents: 120,
			maxAdditionalUsd: 0,
		},
		policy: {
			upstreamMode: "fake_script_only_until_separate_live_authorization",
			noHostFallback: true,
			noRealCredentials: true,
			controllerOwnsMemoryWrites: true,
			verifierRunsOutsideExecutorAuthority: true,
			verifierMustComeFromApprovedRevision: true,
		},
		uiDecisions: PODA_V01_UI_DECISIONS,
		sanitizedWorkspace: {
			valid: sanitized.valid,
			outputDir: sanitized.outputDir,
			copiedFiles: sanitized.copiedFiles,
			missingAllowlistFiles: sanitized.missingAllowlistFiles,
			scanFindings: sanitized.scanFindings,
			derivedDataClass: sanitized.derivedDataClass,
			reasons: sanitized.reasons,
		},
		requiredBeforeRun: [
			"Independently approve the mission contract, acceptance criteria, budget and verifier artifact in a protected revision.",
			"Fill approvedRevisionRef and approvedRevisionSha with that revision.",
			"Provide an explicit operator authorization reference.",
			"Replace the placeholder verifier/candidate artifact sources with the approved revision paths.",
		],
		openPodaCommand: "idu-pi poda cockpit",
		submitCommand:
			`idu-pi poda mission run --mission "${missionFile}" --authorize <AUTHORIZATION_REF> --operator <OPERATOR_ID>`,
		specFile: missionFile,
		notExecuted: true,
	};
	writeJson(planFile, plan);
	if (sanitized.valid) {
		const appData = process.env.APPDATA ?? "";
		const detectedPiPackage = appData
			? join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent")
			: "";
		const piPackageDir =
			detectedPiPackage && existsSync(detectedPiPackage)
				? detectedPiPackage
				: "<PI_PACKAGE_DIR>";
		writeJson(
			missionFile,
			buildPreparedMissionSpec({
				plan: plan as unknown as Record<string, unknown>,
				sanitizedOutputDir: sanitized.outputDir,
				piPackageDir,
				authorizedPaths: plan.authorizedPaths,
			}),
		);
	}
	if (asJson) {
		console.log(JSON.stringify(plan, null, 2));
	} else {
		console.log(describeSanitizedWorkspace(sanitized));
		console.log("");
		console.log(`First mission prepared (NOT executed): ${planFile}`);
		console.log(`  runnable skeleton after approval: ${missionFile}`);
		console.log(`  status: ${plan.status}`);
		console.log(`  open PODA:    ${plan.openPodaCommand}`);
		console.log(`  submit when authorized:`);
		console.log(`    ${plan.submitCommand}`);
	}
	return sanitized.valid ? 0 : 2;
}

function statusCommand(args: string[]): number {
	const dir = getOpt(args, "--dir");
	const asJson = args.includes("--json");
	if (!dir) {
		console.error("mission status requires --dir <missionDir>");
		return 2;
	}
	const resultPath = join(resolve(dir), "mission-result.json");
	if (!existsSync(resultPath)) {
		console.error(`mission result not found: ${resultPath}`);
		return 2;
	}
	const result = JSON.parse(readFileSync(resultPath, "utf8")) as {
		operatorReport?: string;
		[key: string]: unknown;
	};
	if (asJson) console.log(JSON.stringify(result, null, 2));
	else console.log(result.operatorReport ?? JSON.stringify(result, null, 2));
	return 0;
}

export async function runPodaMissionCli(args: string[]): Promise<number> {
	if (args.includes("--help") || args.includes("-h") || args.length === 0) {
		printMissionHelp();
		return 0;
	}
	const command = args[0];
	if (command === "run") return runMissionCommand(args.slice(1));
	if (command === "prepare") return prepareFirstMission(args.slice(1));
	if (command === "status") return statusCommand(args.slice(1));
	console.error(`unknown mission command: ${command}`);
	printMissionHelp();
	return 2;
}
