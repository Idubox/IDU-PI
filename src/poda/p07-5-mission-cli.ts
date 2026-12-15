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
import { getIduHome } from "../config-defaults.js";
import { PODA_V01_UI_DECISIONS } from "./p07-v01-transition.js";
import { buildPodaSanitizedWorkspace, describeSanitizedWorkspace } from "./p07-5-sanitized-workspace.js";
import { runPodaV01Mission, type PodaV01MissionSpec } from "./p07-5-mission-runtime.js";
import { validatePodaMissionContract } from "./poda-mission-contract.js";
import {
	buildPodaMinimalLiveMissionSpec,
	buildPodaObserverFirstMissionSpec,
	PODA_OBSERVER_REQUIRED_FILES,
	PODA_OBSERVER_WORKSPACE_PLAN,
} from "./p07-5-first-mission.js";
import { PodaEventJournal, readPodaJournal } from "./poda-event-journal.js";
import { runPodaObserverWorkspacePreflight } from "./p07-5-workspace-preflight.js";
import {
	buildPodaLiveActivationTemplate,
	PODA_LIVE_MINIMAL_BUDGET,
	PODA_LIVE_MINIMAL_POLICY,
} from "./p07-5-live-readiness.js";

function getOpt(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] && !args[index + 1].startsWith("-")
		? args[index + 1]
		: undefined;
}

function printMissionHelp(): void {
	console.log(
		[
			"Usage: idu-pi poda mission <run|prepare|prepare-live|preflight|watch|status> [options]",
			"",
			"  run --mission <file> --authorize <ref> --operator <id> [--mission-root <dir>] [--follow] [--json]",
			"      Execute one authorized mission through PodaController, the isolated Docker Pi",
			"      executor, the operational broker and two-phase El Pellizco verification.",
			"      --follow streams sanitized journal events while the mission runs.",
			"",
			"  prepare [--output <dir>] [--source <repo>] [--approved-revision <sha>] [--json]",
			"      Create the sanitized observer dependency closure and the non-executed first",
			"      mission. Without --approved-revision only the plan is written.",
			"",
			"  prepare-live --approved-revision <sha> [--output <dir>] [--json]",
			"      Prepare the minimal synthetic D0 LIVE contract and inactive activation template.",
			"      Nothing is launched.",
			"",
			"  preflight --workspace <dir> --dependencies <dir> [--json]",
			"      Prove the sanitized workspace builds with the read-only dependency mount.",
			"",
			"  watch --dir <missionDir> [--timeout-ms <n>]",
			"      Tail the mission journal and print the final operator report.",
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
	const follow = args.includes("--follow");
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
		onJournal: follow
			? (event) => {
					const line = `[journal] ${event.type} ${JSON.stringify(event.data)}`;
					if (asJson) console.error(line);
					else console.log(line);
				}
			: undefined,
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

function prepareFirstMission(args: string[]): number {
	const outputDir = resolve(getOpt(args, "--output") ?? join(process.cwd(), "poda-first-mission"));
	const sourceRepo = resolve(getOpt(args, "--source") ?? process.cwd());
	const verifierRepo = resolve(getOpt(args, "--verifier-repo") ?? sourceRepo);
	const approvedRevision = getOpt(args, "--approved-revision")?.trim() ?? "";
	const asJson = args.includes("--json");
	const sanitized = buildPodaSanitizedWorkspace({
		sourceRepoRoot: sourceRepo,
		outputDir: join(outputDir, "workspace"),
		plan: PODA_OBSERVER_WORKSPACE_PLAN,
	});
	const planFile = join(outputDir, "poda-first-selfdev-readonly-observer.plan.json");
	const missionFile = join(outputDir, "poda-first-selfdev-readonly-observer.mission.json");
	const appData = process.env.APPDATA ?? "";
	const detectedPiPackage = appData
		? join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent")
		: "";
	const piPackageDir =
		getOpt(args, "--pi-package")
		?? (detectedPiPackage && existsSync(detectedPiPackage) ? detectedPiPackage : "<PI_PACKAGE_DIR>");
	const dependencySourceDir = resolve(getOpt(args, "--dependencies") ?? join(sourceRepo, "node_modules"));
	const status = !sanitized.valid
		? "blocked_by_sanitization"
		: !approvedRevision
			? "prepared_pending_approved_revision"
			: "prepared_pending_operator_authorization";
	const plan = {
		schemaVersion: 1,
		missionId: "poda-first-selfdev-readonly-observer",
		status,
		objective:
			"Develop PODA's first read-only observability interface from the sanitized dependency-closed workspace, preserving the Gentle Shell aesthetic and separating equivalent cost, real spend and quotas.",
		acceptanceCriteria: [
			"The sanitized workspace builds and the observer unit tests pass.",
			"The protected randomized acceptance test passes top bar, collapsible side cards, conversation, per-agent streams, tools/events, quotas/tokens/cache/memory and Cerebelo/Pellizco surfaces.",
			"Unknown cost/quota/cache values render as unknown, never zero or fabricated.",
			"API-equivalent cost, real spend and quotas remain visibly separate.",
			"Observing consumes no inference, alters no agent context and interrupts no session.",
			"Empty files, missing exports, incomplete surfaces and hardcoded/fictitious output are rejected by El Pellizco.",
		],
		authorizedPaths: ["src/poda/observer/**", "test/poda-observer.test.ts"],
		requiredFiles: PODA_OBSERVER_REQUIRED_FILES,
		dataClass: sanitized.derivedDataClass,
		budget: {
			maxTurns: 8,
			maxGenerativeProcesses: 8,
			maxGrossTokens: 400_000,
			maxNewTokens: 80_000,
			maxWallClockMs: 900_000,
			maxNativeActivityEvents: 120,
			maxAdditionalUsd: 0,
			providerCaps: { commandcode: { max5hPp: 5, maxWeeklyPp: 2 } },
			reserve5hPct: 20,
			reserveWeeklyPct: 25,
		},
		policy: {
			upstream: "commandcode_real_provider_prepared_inactive",
			activation: "approved_activation_artifact_required",
			noHostFallback: true,
			noRealCredentialsInWorker: true,
			controllerOwnsMemoryWrites: true,
			verifierRunsOutsideExecutorAuthority: true,
			verifierMustComeFromApprovedRevision: true,
			serviceWindowProvenance: "service_window_unpinned",
			unknownModelRevisionAttribution: "none",
		},
		workspacePlan: PODA_OBSERVER_WORKSPACE_PLAN,
		dependencyMount: {
			source: dependencySourceDir,
			target: "/workspace/node_modules",
			readOnly: true,
			present: existsSync(dependencySourceDir),
		},
		verificationCommands: [
			"node node_modules/typescript/bin/tsc -p tsconfig.json",
			"node --test dist/test/poda-observer.test.js",
			"node /verifier/observer-acceptance.cjs",
		],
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
			"Commit the corrected mission contract, protected acceptance script and verifier artifacts in an approved revision.",
			"Fill approvedRevisionRef and approvedRevisionSha with that revision.",
			"Independently approve the activation artifact bound to contract, revision, verifier/budget/policy hashes, RunId, operator and fresh quota.",
			"Provide an explicit operator authorization reference and broker-only CommandCode credential.",
		],
		openPodaCommand: "idu-pi poda cockpit",
		submitCommand:
			`idu-pi poda mission run --mission "${missionFile}" --authorize <AUTHORIZATION_REF> --operator <OPERATOR_ID> --follow`,
		specFile: missionFile,
		notExecuted: true,
	};
	writeJson(planFile, plan);
	if (sanitized.valid && approvedRevision) {
		const spec = buildPodaObserverFirstMissionSpec({
			verifierRepoRoot: verifierRepo,
			approvedRevisionRef: "PODA-OBSERVER-APPROVED",
			approvedRevisionSha: approvedRevision,
			candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
			evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
			observerAcceptanceArtifactPath: "src/poda/verifier/p07-5-observer-acceptance.cjs",
			piPackageDir,
			dependencySourceDir,
			workspaceSourceDir: sanitized.outputDir,
			operatorId: "PENDING_OPERATOR",
			authorizationReference: "PENDING_AUTHORIZATION",
			activation: null,
		});
		writeJson(missionFile, spec);
	}
	if (asJson) {
		console.log(JSON.stringify(plan, null, 2));
	} else {
		console.log(describeSanitizedWorkspace(sanitized));
		console.log("");
		console.log(`First mission plan prepared (NOT executed): ${planFile}`);
		if (sanitized.valid && approvedRevision) {
			console.log(`  executable contract (inactive): ${missionFile}`);
		} else {
			console.log("  executable contract: not written (needs --approved-revision and a valid sanitized workspace)");
		}
		console.log(`  status: ${plan.status}`);
		console.log(`  open PODA:    ${plan.openPodaCommand}`);
		console.log(`  submit when authorized:`);
		console.log(`    ${plan.submitCommand}`);
	}
	return sanitized.valid ? 0 : 2;
}

function prepareMinimalLiveMission(args: string[]): number {
	const outputDir = resolve(getOpt(args, "--output") ?? join(process.cwd(), "poda-live-minimal"));
	const sourceRepo = resolve(getOpt(args, "--source") ?? process.cwd());
	const verifierRepo = resolve(getOpt(args, "--verifier-repo") ?? sourceRepo);
	const approvedRevision = getOpt(args, "--approved-revision")?.trim() ?? "";
	const asJson = args.includes("--json");
	if (!approvedRevision) {
		console.error("prepare-live requires --approved-revision <sha> for the protected verifier artifacts");
		return 2;
	}
	const appData = process.env.APPDATA ?? "";
	const detectedPiPackage = appData
		? join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent")
		: "";
	const piPackageDir =
		getOpt(args, "--pi-package")
		?? (detectedPiPackage && existsSync(detectedPiPackage) ? detectedPiPackage : "<PI_PACKAGE_DIR>");
	const workspace = join(outputDir, "live-workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "input.txt"), "PODA LIVE MINIMAL D0\nSynthetic data only.\n", "utf8");
	const spec = buildPodaMinimalLiveMissionSpec({
		verifierRepoRoot: verifierRepo,
		approvedRevisionRef: "PODA-LIVE-MINIMAL-APPROVED",
		approvedRevisionSha: approvedRevision,
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir,
		workspaceSourceDir: workspace,
		operatorId: "PENDING_OPERATOR",
		authorizationReference: "PENDING_AUTHORIZATION",
		activation: null,
	});
	const missionFile = join(outputDir, "poda-live-minimal-d0.mission.json");
	const activationFile = join(outputDir, "poda-live-minimal-d0.activation-template.json");
	writeJson(missionFile, spec);
	const activation = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: PODA_LIVE_MINIMAL_POLICY,
		runId: "PENDING_RUN_ID",
		operatorId: "PENDING_OPERATOR",
		authorizationReference: "PENDING_AUTHORIZATION",
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: approvedRevision,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel: "PENDING_COMMANDCODE_ACCOUNT",
		quotaSnapshot: null,
	});
	writeJson(activationFile, activation);
	const report = {
		schemaVersion: 1,
		missionId: spec.missionContract.missionId,
		status: "prepared_inactive",
		missionFile,
		activationTemplateFile: activationFile,
		budget: PODA_LIVE_MINIMAL_BUDGET,
		activationRequired: [
			"operator + authorization reference",
			"RunId",
			"CommandCode account label",
			"fresh quota observation before the turn",
			"approved activation artifact hash",
		],
		openPodaCommand: "idu-pi poda cockpit",
		submitCommand: `idu-pi poda mission run --mission "${missionFile}" --authorize <AUTHORIZATION_REF> --operator <OPERATOR_ID> --follow`,
		notExecuted: true,
	};
	writeJson(join(outputDir, "poda-live-minimal-d0.plan.json"), report);
	if (asJson) console.log(JSON.stringify(report, null, 2));
	else {
		console.log(`Minimal LIVE contract prepared (NOT executed): ${missionFile}`);
		console.log(`Activation template (inactive, quota unknown/stale): ${activationFile}`);
		console.log(`Budget: ${JSON.stringify(PODA_LIVE_MINIMAL_BUDGET)}`);
		console.log(`Submit when authorized:`);
		console.log(`  ${report.submitCommand}`);
	}
	return 0;
}

async function preflightCommand(args: string[]): Promise<number> {
	const workspaceDir = getOpt(args, "--workspace");
	const dependencySourceDir = getOpt(args, "--dependencies");
	const missionDir = resolve(getOpt(args, "--mission-dir") ?? join(getIduHome(), "poda", "preflight"));
	const asJson = args.includes("--json");
	if (!workspaceDir || !dependencySourceDir) {
		console.error("mission preflight requires --workspace <dir> and --dependencies <dir>");
		return 2;
	}
	try {
		const evidence = await runPodaObserverWorkspacePreflight({
			workspaceDir: resolve(workspaceDir),
			dependencySourceDir: resolve(dependencySourceDir),
			missionDir,
		});
		writeJson(join(missionDir, "preflight.json"), evidence);
		if (asJson) console.log(JSON.stringify(evidence, null, 2));
		else {
			console.log(`PODA workspace preflight: ${evidence.buildPassed ? "BUILD PASS" : "BUILD FAIL"}`);
			console.log(`  workspace: ${evidence.workspaceDir}`);
			console.log(`  dependencies present: ${evidence.dependencyPresent}`);
			console.log(`  exit code: ${evidence.exitCode ?? "unknown"}`);
			console.log(`  container removed: ${evidence.containerRemoved} | leftovers: ${evidence.leftoversFound}`);
			console.log(`  base files: ${evidence.baseFiles.join(", ")}`);
			console.log(`  evidence: ${join(missionDir, "preflight.json")}`);
		}
		return evidence.buildPassed && evidence.containerRemoved && !evidence.leftoversFound ? 0 : 1;
	} catch (err) {
		console.error(`workspace preflight failed: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

async function watchMission(args: string[]): Promise<number> {
	const dir = getOpt(args, "--dir");
	if (!dir) {
		console.error("mission watch requires --dir <missionDir>");
		return 2;
	}
	const missionDir = resolve(dir);
	const journalPath = join(missionDir, "journal.jsonl");
	const resultPath = join(missionDir, "mission-result.json");
	const timeoutRaw = getOpt(args, "--timeout-ms");
	const timeoutMs = timeoutRaw ? Number(timeoutRaw) : 0;
	const started = Date.now();
	let seen = 0;
	while (true) {
		const events = readPodaJournal(journalPath);
		for (const event of events.slice(seen)) {
			console.log(`[journal] ${event.type} ${JSON.stringify(event.data)}`);
		}
		seen = events.length;
		if (existsSync(resultPath)) {
			const result = JSON.parse(readFileSync(resultPath, "utf8")) as { operatorReport?: string };
			if (result.operatorReport) console.log(result.operatorReport);
			return 0;
		}
		if (timeoutMs > 0 && Date.now() - started >= timeoutMs) return 0;
		await new Promise((resolveWait) => setTimeout(resolveWait, 250));
	}
}

function statusCommand(args: string[]): number {	const dir = getOpt(args, "--dir");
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
	if (command === "prepare-live") return prepareMinimalLiveMission(args.slice(1));
	if (command === "preflight") return preflightCommand(args.slice(1));
	if (command === "watch") return watchMission(args.slice(1));
	if (command === "status") return statusCommand(args.slice(1));
	console.error(`unknown mission command: ${command}`);
	printMissionHelp();
	return 2;
}
