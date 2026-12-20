/**
 * PODA v0.1 — cockpit-facing mission commands.
 *
 * These commands reuse the existing `idu-pi poda` entry point. `run` is the
 * real operational path; `prepare` creates the sanitized workspace and the
 * non-executed first self-development mission; `status` reads persisted
 * evidence without launching anything.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getIduHome } from "../config-defaults.js";
import { PODA_V01_UI_DECISIONS } from "./p07-v01-transition.js";
import { buildPodaSanitizedWorkspace, describeSanitizedWorkspace } from "./p07-5-sanitized-workspace.js";
import {
	materializePodaUntrustedCandidateCheckpoint,
	validatePodaUntrustedCandidateCheckpoint,
} from "./p07-5-untrusted-candidate-checkpoint.js";
import { runPodaV01Mission, type PodaMissionIsolation, type PodaV01MissionSpec } from "./p07-5-mission-runtime.js";
import { podaMissionSandboxAvailable } from "./sandbox/windows-sandbox.js";
import { validatePodaMissionContract } from "./poda-mission-contract.js";
import {
	buildPodaEconomicContinuityProbeMissionSpec,
	buildPodaMinimalLiveMissionSpec,
	buildPodaObserverFirstMissionSpec,
	buildPodaReasoningWriteProbeMissionSpec,
	PODA_ECONOMIC_CONTINUITY_APPROVAL_PHRASE,
	PODA_ECONOMIC_CONTINUITY_BUDGET,
	PODA_ECONOMIC_CONTINUITY_MAX_OUTPUT_TOKENS_PER_REQUEST,
	PODA_ECONOMIC_CONTINUITY_MISSION_ID,
	PODA_ECONOMIC_CONTINUITY_POLICY,
	PODA_ECONOMIC_CONTINUITY_PRESSURE_CLASSIFICATION,
	PODA_OBSERVER_POLICY,
	PODA_OBSERVER_REQUIRED_FILES,
	PODA_OBSERVER_WORKSPACE_PLAN,
	PODA_REASONING_PROBE_BUDGET,
	PODA_REASONING_PROBE_MISSION_ID,
	PODA_REASONING_PROBE_POLICY,
} from "./p07-5-first-mission.js";
import { PodaEventJournal, readPodaJournal } from "./poda-event-journal.js";
import { runPodaObserverWorkspacePreflight } from "./p07-5-workspace-preflight.js";
import {
	buildPodaLiveActivationTemplate,
	PODA_LIVE_MINIMAL_BUDGET,
	PODA_LIVE_MINIMAL_POLICY,
} from "./p07-5-live-readiness.js";
import { buildIdentityAsExpected, collectPodaBuildIdentity } from "./p07-5-build-identity.js";
import {
	type PodaLiveAuthorizationFile,
} from "./p07-5-live-authorization.js";
import {
	checkCommandCodeBillingGateForP051WithKey,
	createCommandCodeQuotaReaderFromKey,
} from "./p05-1-continuity-pilot.js";
import type { P051CommandCodeBillingGateResult } from "./p05-1-continuity-pilot.js";
import type { QuotaSnapshot } from "../types.js";

/**
 * Where a prepared mission runs: `--isolation docker|poda-sandbox`. By default PODA's own sandbox, wherever it is
 * available, so that a mission needs no Docker; Docker otherwise.
 */
function preparedIsolation(args: string[]): PodaMissionIsolation {
	if (!args.includes("--isolation")) return podaMissionSandboxAvailable() ? "poda-sandbox" : "docker";
	const asked = getOpt(args, "--isolation");
	if (asked !== "docker" && asked !== "poda-sandbox") throw new Error(`--isolation must be docker or poda-sandbox, not ${asked ?? "nothing"}`);
	return asked;
}

/**
 * A Docker mission keeps the spec it always had, field for field: its hashes do not change. A sandbox mission's
 * contract says where it runs, so that what the operator approves is what runs.
 */
function withIsolation(isolation: PodaMissionIsolation, spec: PodaV01MissionSpec): PodaV01MissionSpec {
	if (isolation === "docker") return spec;
	const where = (text: string): string =>
		text
			.replace(/\b([Mm])ission containers are removed\b/g, "$1ission sandbox runs are cleaned")
			.replace(/\bContainers are removed\b/g, "Sandbox runs are cleaned")
			.replace(/\bDocker\b/g, "PODA's sandbox");
	const contract = spec.missionContract;
	return {
		...spec,
		isolation,
		missionContract: { ...contract, objective: where(contract.objective), acceptanceCriteria: contract.acceptanceCriteria.map(where) },
	};
}

function getOpt(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] && !args[index + 1].startsWith("-")
		? args[index + 1]
		: undefined;
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
		.join(",")}}`;
}

function sha256Value(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function sha256Bytes(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}

function printMissionHelp(): void {
	console.log(
		[
			"Usage: idu-pi poda mission <run|prepare|prepare-live|prepare-reasoning-probe|prepare-continuity-probe|preflight|watch|status> [options]",
			"",
			"  run --mission <file> --authorize <ref> --operator <id> [options]",
			"      Execute one authorized mission through PodaController, the isolated Pi executor",
			"      (PODA's sandbox or Docker, as the mission says), the operational broker and",
			"      two-phase El Pellizco verification.",
			"      --follow streams sanitized journal events while the mission runs.",
			"      --cancel-from-stdin cancels the mission when its standard input closes.",
			"      Live path: --authorization-file <file> --credential-stdin [--authorization-registry <file>]",
			"      (stdin only; never pass credentials via argv, environment, files or logs).",
			"      Offline rehearsal (no real provider): --offline-rehearsal --offline-fixture <file>",
			"      with --authorization-file <file> --credential-stdin; scripted upstream only.",
			"",
			"  prepare [--output <dir>] [--source <repo>] [--approved-revision <sha>] [--r5-checkpoint <dir>] [--json]",
			"      Create the sanitized observer dependency closure and the non-executed first",
			"      mission. Without --approved-revision only the plan is written.",
			"      --r5-checkpoint explicitly authorizes reusing the sanitized untrusted R5 partial candidate.",
			"",
			"  prepare-live --approved-revision <sha> [--operator <id>] [--authorize <ref>] [--output <dir>] [--json]",
			"      Prepare the minimal synthetic D0 LIVE contract and inactive activation template.",
			"      Nothing is launched; the external authorization artifact is still required.",
			"",
			"  prepare-reasoning-probe --approved-revision <sha> [--operator <id>] [--authorize <ref>] [--output <dir>] [--json prefix]",
			"  prepare-continuity-probe --approved-revision <sha> [--operator <id>] [--authorize <ref>] [--output <dir>] [--json]",
			"      Prepare the independent minimal D0 reasoning/write probe contract (small programming file,",
			"      reduced explicit budget, modular reasoning_effort profile off/low) and inactive activation template.",
			"      Nothing is launched; no real authorization or experimental inference occurs.",
			"",
			"  Every prepare command takes --isolation docker|poda-sandbox. By default the mission",
			"  runs in PODA's sandbox where it exists (Windows with poda-sandbox.exe), in Docker otherwise.",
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
			"Live execution requires the external operator authorization + activation artifact and a",
			"fresh quota/billing check; a mission spec or environment flag alone never authorizes it.",
		].join("\n"),
	);
}

function loadMissionSpecFromObject(raw: PodaV01MissionSpec): PodaV01MissionSpec {
	if (!raw || raw.schemaVersion !== 1 || !raw.missionContract) {
		throw new Error("mission file must contain schemaVersion 1 and a missionContract");
	}
	const validation = validatePodaMissionContract(raw.missionContract);
	if (!validation.valid) {
		throw new Error(`mission contract invalid: ${validation.reasons.join("; ")}`);
	}
	return raw;
}

function loadMissionSpec(path: string): PodaV01MissionSpec {
	return loadMissionSpecFromObject(JSON.parse(readFileSync(path, "utf8")) as PodaV01MissionSpec);
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readStdinLine(): Promise<string> {
	return new Promise((resolveLine) => {
		let buffer = "";
		let settled = false;
		const done = (value: string) => {
			if (settled) return;
			settled = true;
			try {
				process.stdin.pause();
			} catch {
				// ignore
			}
			resolveLine(value.trim());
		};
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk: string) => {
			buffer += chunk;
			const newline = buffer.search(/\r?\n/);
			if (newline >= 0) done(buffer.slice(0, newline));
		});
		process.stdin.on("end", () => done(buffer.split(/\r?\n/)[0] ?? ""));
		process.stdin.on("error", () => done(""));
		process.stdin.resume();
	});
}

/** For a program that drives the mission: closing this input, also by dying, cancels it. */
function cancelWhenStdinCloses(): { readonly signal: AbortSignal; release(): void } {
	const controller = new AbortController();
	const cancel = (): void => controller.abort();
	if (process.stdin.readableEnded || process.stdin.destroyed) cancel();
	process.stdin.once("end", cancel);
	process.stdin.once("error", cancel);
	process.stdin.once("close", cancel);
	process.stdin.resume();
	return {
		signal: controller.signal,
		release: () => {
			for (const event of ["end", "error", "close"]) process.stdin.off(event, cancel);
			process.stdin.pause();
			process.stdin.unref?.();
		},
	};
}

interface PodaOfflineFixture {
	readonly quotaSnapshots: readonly QuotaSnapshot[];
	readonly billingGates: readonly P051CommandCodeBillingGateResult[];
}

function fixtureReader(fixture: PodaOfflineFixture) {
	if (fixture.quotaSnapshots.length === 0 || fixture.billingGates.length === 0) {
		throw new Error("offline fixture requires quotaSnapshots and billingGates");
	}
	let quotaIndex = 0;
	let gateIndex = 0;
	return {
		quotaReader: async () => fixture.quotaSnapshots[Math.min(quotaIndex++, fixture.quotaSnapshots.length - 1)]!,
		billingGate: async () => fixture.billingGates[Math.min(gateIndex++, fixture.billingGates.length - 1)]!,
	};
}

async function runMissionCommand(args: string[]): Promise<number> {
	const missionPath = getOpt(args, "--mission");
	const authorize = getOpt(args, "--authorize");
	const operator = getOpt(args, "--operator");
	const missionRoot = getOpt(args, "--mission-root");
	const authorizationFile = getOpt(args, "--authorization-file");
	const authorizationRegistry = getOpt(args, "--authorization-registry");
	const offlineFixturePath = getOpt(args, "--offline-fixture");
	const credentialStdin = args.includes("--credential-stdin");
	const offlineRehearsal = args.includes("--offline-rehearsal");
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
	let rawSpecSha256: string;
	try {
		const rawBytes = readFileSync(resolve(missionPath));
		rawSpecSha256 = createHash("sha256").update(rawBytes).digest("hex");
		spec = JSON.parse(rawBytes.toString("utf8")) as PodaV01MissionSpec;
		spec = loadMissionSpecFromObject(spec);
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 2;
	}
	if (cancelAfter) {
		const parsed = Number(cancelAfter);
		if (Number.isFinite(parsed) && parsed > 0) spec = { ...spec, cancelAfterMs: parsed };
	}
	if (
		authorizationRegistry &&
		(!offlineRehearsal || spec.upstream.mode !== "fake_script")
	) {
		console.error(
			"--authorization-registry is only permitted with explicit --offline-rehearsal and a fake_script upstream",
		);
		return 2;
	}
	let authorizationFileData: PodaLiveAuthorizationFile | null = null;
	if (authorizationFile) {
		try {
			const parsed = JSON.parse(readFileSync(resolve(authorizationFile), "utf8")) as PodaLiveAuthorizationFile;
			if (!parsed || parsed.schemaVersion !== 1 || !parsed.authorization || !parsed.activation) {
				throw new Error("authorization file must contain schemaVersion 1, authorization and activation");
			}
			authorizationFileData = parsed;
		} catch (err) {
			console.error(`authorization file invalid: ${err instanceof Error ? err.message : String(err)}`);
			return 2;
		}
	}
	if (offlineFixturePath && !offlineRehearsal) {
		console.error("--offline-fixture is only permitted together with --offline-rehearsal");
		return 2;
	}
	if (offlineRehearsal && !offlineFixturePath) {
		console.error("--offline-rehearsal requires --offline-fixture with fictitious quota/billing probes");
		return 2;
	}
	const credential = credentialStdin ? await readStdinLine() : undefined;
	let quotaReader: (() => Promise<QuotaSnapshot>) | undefined;
	let liveBillingGate: (() => Promise<P051CommandCodeBillingGateResult>) | undefined;
	if (offlineFixturePath) {
		const fixture = JSON.parse(readFileSync(resolve(offlineFixturePath), "utf8")) as PodaOfflineFixture;
		const readers = fixtureReader(fixture);
		quotaReader = readers.quotaReader;
		liveBillingGate = readers.billingGate;
	} else if (credential) {
		quotaReader = createCommandCodeQuotaReaderFromKey(credential);
		liveBillingGate = () => checkCommandCodeBillingGateForP051WithKey(credential);
	}
	const cancellation = args.includes("--cancel-from-stdin") ? cancelWhenStdinCloses() : null;
	const result = await runPodaV01Mission({
		spec,
		abortSignal: cancellation?.signal,
		operatorId: operator,
		authorizationReference: authorize,
		missionRootDir: missionRoot ? resolve(missionRoot) : undefined,
		brokerProviderCredential: credential,
		quotaReader,
		liveBillingGate,
		liveAuthorization: authorizationFileData?.authorization ?? null,
		liveActivation: authorizationFileData?.activation ?? null,
		specRawSha256: rawSpecSha256,
		authorizationRegistryPath: authorizationRegistry ? resolve(authorizationRegistry) : undefined,
		offlineRehearsal,
		onJournal: follow
			? (event) => {
					const line = `[journal] ${event.type} ${JSON.stringify(event.data)}`;
					if (asJson) console.error(line);
					else console.log(line);
				}
			: undefined,
	}).finally(() => cancellation?.release());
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
	const isolation = preparedIsolation(args);
	const verifierRepo = resolve(getOpt(args, "--verifier-repo") ?? sourceRepo);
	const approvedRevision = getOpt(args, "--approved-revision")?.trim() ?? "";
	const r5CheckpointDir = getOpt(args, "--r5-checkpoint")?.trim() ?? "";
	const asJson = args.includes("--json");
	if (approvedRevision && !/^[0-9a-f]{40}$/i.test(approvedRevision)) {
		console.error("prepare requires --approved-revision <full 40-hex commit SHA> for all revision fields");
		return 2;
	}
	const sanitized = buildPodaSanitizedWorkspace({
		sourceRepoRoot: sourceRepo,
		outputDir: join(outputDir, "workspace"),
		plan: PODA_OBSERVER_WORKSPACE_PLAN,
	});
	let untrustedCandidateCheckpoint: {
		checkpointId: string;
		sourceSha256: string;
		artifactSha256: string;
		relativePath: string;
		authorizedForMission: true;
		untrusted: true;
	} | null = null;
	if (r5CheckpointDir) {
		if (!sanitized.valid) {
			console.error("prepare cannot materialize the R5 checkpoint into an invalid sanitized workspace");
			return 2;
		}
		const validation = validatePodaUntrustedCandidateCheckpoint({
			checkpointDir: resolve(r5CheckpointDir),
			expectedSourceSha256: null,
		});
		if (!validation.valid || !validation.checkpoint || !validation.sourceSha256) {
			console.error(`R5 candidate checkpoint rejected: ${validation.reasons.join("; ")}`);
			return 2;
		}
		const materialized = materializePodaUntrustedCandidateCheckpoint({
			checkpointDir: resolve(r5CheckpointDir),
			targetWorkspaceDir: sanitized.outputDir,
			authorized: true,
			expectedSourceSha256: validation.sourceSha256,
		});
		untrustedCandidateCheckpoint = {
			checkpointId: validation.checkpoint.checkpointId,
			sourceSha256: materialized.sourceSha256,
			artifactSha256: validation.checkpoint.artifactSha256,
			relativePath: validation.checkpoint.provenance.sourceRelativePath,
			authorizedForMission: true,
			untrusted: true,
		};
	}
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
	const operatorId = getOpt(args, "--operator")?.trim() || "PENDING_OPERATOR";
	const authorizationReference = getOpt(args, "--authorize")?.trim() || "PENDING_AUTHORIZATION";
	const operatorLinked =
		operatorId !== "PENDING_OPERATOR" && authorizationReference !== "PENDING_AUTHORIZATION";
	const status = !sanitized.valid
		? "blocked_by_sanitization"
		: !approvedRevision
			? "prepared_pending_approved_revision"
			: !operatorLinked
				? "prepared_pending_operator_authorization"
				: "prepared_inactive_ready_for_activation";
	const activationFile = join(outputDir, "poda-first-selfdev-readonly-observer.activation-template.json");
	const operatorArg = operatorLinked ? operatorId : "<OPERATOR_ID>";
	const authorizeArg = operatorLinked ? authorizationReference : "<AUTHORIZATION_REF>";
	let missionSpecSha256: string | null = null;
	let activationTemplateSha256: string | null = null;
	let activationTemplate: ReturnType<typeof buildPodaLiveActivationTemplate> | null = null;
	let specForPlan: PodaV01MissionSpec | null = null;
	if (sanitized.valid && approvedRevision) {
		const spec = withIsolation(isolation, buildPodaObserverFirstMissionSpec({
			verifierRepoRoot: verifierRepo,
			approvedRevisionRef: approvedRevision,
			approvedRevisionSha: approvedRevision,
			candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
			evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
			observerAcceptanceArtifactPath: "src/poda/verifier/p07-5-observer-acceptance.cjs",
			observerWorkerArtifactPath: "src/poda/verifier/p07-5-observer-candidate-worker.cjs",
			observerObservationArtifactPath: "src/poda/verifier/p07-5-observer-observation.cjs",
			piPackageDir,
			dependencySourceDir,
			workspaceSourceDir: sanitized.outputDir,
			operatorId,
			authorizationReference,
			activation: null,
			untrustedCandidateCheckpoint,
		}));
		specForPlan = spec;
		const missionBytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
		writeFileSync(missionFile, missionBytes, "utf8");
		missionSpecSha256 = sha256Bytes(missionBytes);
		activationTemplate = buildPodaLiveActivationTemplate({
			missionContract: spec.missionContract,
			policy: PODA_OBSERVER_POLICY,
			runId: "PENDING_RUN_ID",
			operatorId,
			authorizationReference,
			approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
			approvedRevisionSha: approvedRevision,
			verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
			accountLabel: "PENDING_COMMANDCODE_ACCOUNT",
			credentialFingerprintSha256: "0".repeat(64),
			build: buildIdentityAsExpected(collectPodaBuildIdentity({ repoRoot: sourceRepo })),
			quotaSnapshot: null,
		});
		const activationBytes = Buffer.from(`${JSON.stringify(activationTemplate, null, 2)}\n`, "utf8");
		writeFileSync(activationFile, activationBytes, "utf8");
		activationTemplateSha256 = sha256Bytes(activationBytes);
	}
	const plan = {
		schemaVersion: 1,
		missionId: "poda-first-selfdev-readonly-observer",
		status,
		objective:
			"Develop PODA's first read-only observability interface from the sanitized dependency-closed workspace, preserving the Gentle Shell aesthetic and separating equivalent cost, real spend and quotas.",
		acceptanceCriteria: [
			"The sanitized workspace builds and the observer unit tests pass.",
			"The protected randomized acceptance test passes content and behavior checks for top bar, collapsible side cards, conversation, per-agent public responses/streams, tools/events, sessions, backpacks, changes, evidence, Engram, quotas/tokens/cache/economy/memory, Cerebelo and El Pellizco surfaces.",
			"Backpacks expose tools/skills/MCP and exposed/omitted/unknown capabilities with evidence; changes show paths, status and authorized diff state; evidence references journal/ledger/verifications/artifacts; sessions show identifiers, executors, continuity and reuse.",
			"Engram renders available/unavailable/not_mounted/unknown plus effective read/write permissions without fabricating data.",
			"Tokens/cache separate gross/new/input/output/cacheRead/cacheWrite/conservative reservations; economy separates additional spend, API-equivalent cost, included credits and quotas.",
			"Missing data renders as unknown or explicit state, legitimate zeroes render as 0, incremental updates are idempotent under duplicate events, and public responses per agent are preserved.",
			"Observing consumes no inference, alters no agent context/cache/sessions/controller state, writes no files and interrupts no session.",
			"Empty files, missing exports, incomplete surfaces, forged output and hardcoded/fictitious output are rejected by El Pellizco.",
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
		operatorId,
		authorizationReference,
		operatorLinked,
		policy: {
			policyVersion: PODA_OBSERVER_POLICY.policyVersion,
			policySha256: sha256Value(PODA_OBSERVER_POLICY),
			upstream: "commandcode_real_provider_prepared_inactive",
			activation: "approved_activation_artifact_required",
			noHostFallback: true,
			noRealCredentialsInWorker: true,
			controllerOwnsMemoryWrites: true,
			controllerRunsProtectedCommands: true,
			verifierRunsOutsideExecutorAuthority: true,
			verifierMustComeFromApprovedRevision: true,
			observerIsReadOnly: true,
			observerConsumesInference: false,
			serviceWindowProvenance: "service_window_unpinned",
			unknownModelRevisionAttribution: "none",
		},
		workspacePlan: PODA_OBSERVER_WORKSPACE_PLAN,
		// In PODA's sandbox the tree is copied plain beside the workspace, where Node finds it, and read only.
		dependencyMount: {
			source: dependencySourceDir,
			target: isolation === "docker" ? "/workspace/node_modules" : "<mission>/node_modules (plain copy)",
			readOnly: true,
			present: existsSync(dependencySourceDir),
		},
		verificationCommands: [
			"node node_modules/typescript/bin/tsc -p tsconfig.json",
			"node --test dist/test/poda-observer.test.js",
			"node /verifier/observer-acceptance.cjs --tag {{RANDOM_TAG}}",
		],
		uiDecisions: PODA_V01_UI_DECISIONS,
		untrustedCandidateCheckpoint,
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
		activationTemplateFile: activationTemplateSha256 ? activationFile : null,
		activationTemplateSha256,
		missionSpecSha256,
		definitiveHashes: {
			missionSpecSha256,
			activationTemplateSha256,
			policySha256: sha256Value(PODA_OBSERVER_POLICY),
			contractSha256: specForPlan ? sha256Value(specForPlan.missionContract) : null,
			budgetSha256: specForPlan ? sha256Value(specForPlan.missionContract.budget) : null,
			verifierArtifactSha256: specForPlan?.missionContract.independentVerifier.verifierArtifactSha256 ?? null,
		},
		policySha256: sha256Value(PODA_OBSERVER_POLICY),
		supervisedCycle: {
			enabled: true,
			maxAttempts: 8,
			correctiveTurns: "only_from_sanitized_verified_defects",
			earlyFinishOnPass: true,
			controllerRunsProtectedCommands: true,
		},
		outputLimit: {
			maxOutputTokensPerRequest: specForPlan?.executor.maxOutputTokensPerRequest ?? null,
			scope: "per_request_policy_ceiling_not_a_verified_model_capability",
			notes:
				"R3 showed the legacy 512-output-token ceiling can be fully consumed by reasoning; the observer mission uses an explicit mission-scoped 8192-token per-request ceiling while broker admission still clamps against remaining mission gross/new budgets and reserves.",
		},
		reasoningProfile: specForPlan?.executor.reasoning
			? {
					profileId: specForPlan.executor.reasoning.profileId,
					requestedEffort: specForPlan.executor.reasoning.requested.effort,
					requested: specForPlan.executor.reasoning.requested,
					capabilities: specForPlan.executor.reasoning.capabilities,
					pi: specForPlan.executor.reasoning.pi,
				}
			: null,
		workUnitPlan: {
			strategy:
				"small verifiable responsibility fragments within 8 authorized attempts (7 planned fragments and 1 attempt reserved for corrective work); small initial write followed by incremental edit; one file deliverable per fragment; contract reads limited to line ranges (offset/limit) because broker admission counts every body byte as a token; large renderers built in stages (small skeleton write, then edits by responsibility); avoid multiple large files or monolithic writes",
			plannedTurns: specForPlan?.turns.length ?? null,
			maxAttempts: 8,
			turns: (specForPlan?.turns ?? []).map((turn, index) => ({
				workUnit: index + 1,
				workUnitId: turn.workUnitId ?? null,
				criterionRef: turn.criterionRef ?? null,
				responsibility: turn.responsibility ?? null,
				partialCriteriaIds: (turn.partialCriteria ?? []).map((criterion) => criterion.id),
				promptBytes: Buffer.byteLength(turn.prompt, "utf8"),
			})),
		},
		offlineRehearsalScript:
			`node "${join(sourceRepo, "scripts", "poda-p07-5", "run-observer-offline.mjs")}" --output <OFFLINE_OUTPUT_DIR>`,
		offlineRehearsalNote:
			"The prepared observer spec uses real_provider and cannot run with --offline-rehearsal; use the integral offline script with fictitious fixtures instead.",
		openPodaCommand: "idu-pi poda cockpit",
		submitCommand:
			`node "${join(sourceRepo, "dist", "src", "cli.js")}" poda mission run --mission "${missionFile}" --authorize "${authorizeArg}" --operator "${operatorArg}" --authorization-file <AUTHORIZATION_FILE> --credential-stdin --follow`,
		specFile: missionFile,
		notExecuted: true,
	};
	writeJson(planFile, plan);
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
	const isolation = preparedIsolation(args);
	const verifierRepo = resolve(getOpt(args, "--verifier-repo") ?? sourceRepo);
	const approvedRevision = getOpt(args, "--approved-revision")?.trim() ?? "";
	const operatorId = getOpt(args, "--operator")?.trim() || "PENDING_OPERATOR";
	const authorizationReference = getOpt(args, "--authorize")?.trim() || "PENDING_AUTHORIZATION";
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
	const nonce = randomBytes(8).toString("hex");
	writeFileSync(
		join(workspace, "input.txt"),
		`PODA LIVE MINIMAL D0\nPODA_LIVE_NONCE=${nonce}\nSynthetic data only.\n`,
		"utf8",
	);
	const spec = withIsolation(isolation, buildPodaMinimalLiveMissionSpec({
		verifierRepoRoot: verifierRepo,
		approvedRevisionRef: "PODA-LIVE-MINIMAL-APPROVED",
		approvedRevisionSha: approvedRevision,
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir,
		workspaceSourceDir: workspace,
		nonce,
		operatorId,
		authorizationReference,
		activation: null,
	}));
	const missionFile = join(outputDir, "poda-live-minimal-d0.mission.json");
	const activationFile = join(outputDir, "poda-live-minimal-d0.activation-template.json");
	writeJson(missionFile, spec);
	const activation = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: PODA_LIVE_MINIMAL_POLICY,
		runId: "PENDING_RUN_ID",
		operatorId,
		authorizationReference,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: approvedRevision,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel: "PENDING_COMMANDCODE_ACCOUNT",
		credentialFingerprintSha256: "0".repeat(64),
		build: buildIdentityAsExpected(collectPodaBuildIdentity({ repoRoot: sourceRepo })),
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
			"experimental credential fingerprint (sha256; never the credential)",
			"approved build identity (revision, buildId, artifact manifest, clean tree)",
			"external operator authorization artifact bound to the raw mission spec bytes",
		],
		openPodaCommand: "idu-pi poda cockpit",
		submitCommand: `node dist/src/cli.js poda mission run --mission "${missionFile}" --authorize <AUTHORIZATION_REF> --operator <OPERATOR_ID> --authorization-file <AUTHORIZATION_FILE> --credential-stdin --follow`,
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

function prepareReasoningProbeMission(args: string[]): number {
	const outputDir = resolve(
		getOpt(args, "--output") ?? join(process.cwd(), "poda-reasoning-probe"),
	);
	const sourceRepo = resolve(getOpt(args, "--source") ?? process.cwd());
	const isolation = preparedIsolation(args);
	const verifierRepo = resolve(getOpt(args, "--verifier-repo") ?? sourceRepo);
	const approvedRevision = getOpt(args, "--approved-revision")?.trim() ?? "";
	const operatorId = getOpt(args, "--operator")?.trim() || "PENDING_OPERATOR";
	const authorizationReference =
		getOpt(args, "--authorize")?.trim() || "PENDING_AUTHORIZATION";
	const requestedEffort = (getOpt(args, "--effort") ?? "off").trim();
	const asJson = args.includes("--json");
	if (!approvedRevision || !/^[0-9a-f]{40}$/i.test(approvedRevision)) {
		console.error(
			"prepare-reasoning-probe requires --approved-revision <full 40-hex commit SHA>",
		);
		return 2;
	}
	if (requestedEffort !== "off" && requestedEffort !== "low") {
		console.error("prepare-reasoning-probe --effort must be off or low");
		return 2;
	}
	const operatorLinked =
		operatorId !== "PENDING_OPERATOR" &&
		authorizationReference !== "PENDING_AUTHORIZATION";
	const workspace = join(outputDir, "workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(
		join(workspace, "README.md"),
		"PODA independent D0 reasoning/write probe workspace. Only temperature.mjs is authorized. Synthetic data only.\n",
		"utf8",
	);
	const appData = process.env.APPDATA ?? "";
	const detectedPiPackage = appData
		? join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent")
		: "";
	const piPackageDir =
		getOpt(args, "--pi-package") ??
		(detectedPiPackage && existsSync(detectedPiPackage)
			? detectedPiPackage
			: "<PI_PACKAGE_DIR>");
	const spec = withIsolation(isolation, buildPodaReasoningWriteProbeMissionSpec({
		verifierRepoRoot: verifierRepo,
		approvedRevisionRef: approvedRevision,
		approvedRevisionSha: approvedRevision,
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir,
		workspaceSourceDir: workspace,
		operatorId,
		authorizationReference,
		activation: null,
		reasoningEffort: requestedEffort,
	}));
	const missionFile = join(outputDir, `${PODA_REASONING_PROBE_MISSION_ID}.mission.json`);
	const activationFile = join(
		outputDir,
		`${PODA_REASONING_PROBE_MISSION_ID}.activation-template.json`,
	);
	const missionBytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
	writeFileSync(missionFile, missionBytes, "utf8");
	const missionSpecSha256 = sha256Bytes(missionBytes);
	const activationTemplate = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: PODA_REASONING_PROBE_POLICY,
		runId: "PENDING_RUN_ID",
		operatorId,
		authorizationReference,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: approvedRevision,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel: "PENDING_COMMANDCODE_ACCOUNT",
		credentialFingerprintSha256: "0".repeat(64),
		build: buildIdentityAsExpected(collectPodaBuildIdentity({ repoRoot: sourceRepo })),
		quotaSnapshot: null,
	});
	const activationBytes = Buffer.from(`${JSON.stringify(activationTemplate, null, 2)}\n`, "utf8");
	writeFileSync(activationFile, activationBytes, "utf8");
	const activationTemplateSha256 = sha256Bytes(activationBytes);
	const policySha256 = sha256Value(PODA_REASONING_PROBE_POLICY);
	const operatorArg = operatorLinked ? operatorId : "<OPERATOR_ID>";
	const authorizeArg = operatorLinked ? authorizationReference : "<AUTHORIZATION_REF>";
	const status = operatorLinked
		? "prepared_inactive_ready_for_activation"
		: "prepared_pending_operator_authorization";
	const plan = {
		schemaVersion: 1,
		missionId: PODA_REASONING_PROBE_MISSION_ID,
		status,
		objective:
			`Independent minimal D0 reasoning-effort control and small programming write probe through real Pi + CommandCode experimental, ${isolation === "docker" ? "Docker" : "PODA's sandbox"} and broker, with no model/provider fallback.`,
		operatorId,
		authorizationReference,
		operatorLinked,
		policy: PODA_REASONING_PROBE_POLICY,
		policySha256,
		budget: spec.missionContract.budget,
		budgetJustification:
			"One turn/process and a small single-file coding task need only one small provider interaction; 20k gross / 12k new fits the 8192 per-request ceiling under the precautionary byte admission ceiling (small prompt + 64 template + 128 safety + 8192 output) while staying far below observer budget; quotas/reserves/$0 cap unchanged.",
		outputLimit: {
			maxOutputTokensPerRequest: spec.executor.maxOutputTokensPerRequest,
			scope: "per_request_policy_ceiling_not_a_verified_model_capability",
		},
		reasoningProfile: {
			profileId: spec.executor.reasoning?.profileId ?? null,
			requestedEffort: spec.executor.reasoning?.requested.effort ?? null,
			requested: spec.executor.reasoning?.requested ?? null,
			capabilities: spec.executor.reasoning?.capabilities ?? null,
			pi: spec.executor.reasoning?.pi ?? null,
		},
		acceptanceCriteria: spec.missionContract.acceptanceCriteria,
		task: {
			authorizedPaths: spec.missionContract.authorizedPaths,
			requiredFiles:
				spec.verification.criteria.requiredFiles?.map((file) => ({
					path: file.path,
					minBytes: file.minBytes ?? null,
					containsText: file.containsText ?? null,
				})) ?? [],
			behavioralAcceptanceCommandId:
				spec.verification.criteria.commands?.find(
					(command) => command.id === "reasoning-write-probe-behavior",
				)?.id ?? null,
			workspaceSourceDir: workspace,
			notNonceOnly: true,
		},
		activationTemplateFile: activationFile,
		activationTemplateSha256,
		missionSpecSha256,
		definitiveHashes: {
			missionSpecSha256,
			activationTemplateSha256,
			policySha256,
			contractSha256: sha256Value(spec.missionContract),
			budgetSha256: sha256Value(spec.missionContract.budget),
			verifierArtifactSha256:
				spec.missionContract.independentVerifier.verifierArtifactSha256,
		},
		supervisedCycle: spec.supervisedCycle ?? null,
		offlineRehearsalScript: `node "${join(sourceRepo, "scripts", "poda-p07-5", "run-reasoning-probe-offline.mjs")}" --output <OFFLINE_OUTPUT_DIR>`,
		offlineRehearsalNote:
			"The prepared probe spec uses real_provider and cannot run with --offline-rehearsal; use the integral offline script with fictitious fixtures instead.",
		submitCommand: `node "${join(sourceRepo, "dist", "src", "cli.js")}" poda mission run --mission "${missionFile}" --authorize "${authorizeArg}" --operator "${operatorArg}" --authorization-file <AUTHORIZATION_FILE> --credential-stdin --follow`,
		specFile: missionFile,
		notExecuted: true,
	};
	const planFile = join(outputDir, `${PODA_REASONING_PROBE_MISSION_ID}.plan.json`);
	writeJson(planFile, plan);
	if (asJson) console.log(JSON.stringify(plan, null, 2));
	else {
		console.log(`Reasoning/write probe contract prepared (NOT executed): ${planFile}`);
		console.log(`  mission: ${missionFile}`);
		console.log(`  status: ${status}`);
		console.log(`  budget: ${JSON.stringify(PODA_REASONING_PROBE_BUDGET)}`);
		console.log(`  reasoning effort: ${requestedEffort} (CommandCode endpoint acceptance remains unverified until a real authorized probe)`);
		console.log(`  submit when authorized: ${plan.submitCommand}`);
	}
	return 0;
}

function prepareContinuityProbeMission(args: string[]): number {
	const outputDir = resolve(
		getOpt(args, "--output") ?? join(process.cwd(), "poda-economic-continuity-probe"),
	);
	const sourceRepo = resolve(getOpt(args, "--source") ?? process.cwd());
	const isolation = preparedIsolation(args);
	const verifierRepo = resolve(getOpt(args, "--verifier-repo") ?? sourceRepo);
	const approvedRevision = getOpt(args, "--approved-revision")?.trim() ?? "";
	const operatorId = getOpt(args, "--operator")?.trim() || "PENDING_OPERATOR";
	const authorizationReference =
		getOpt(args, "--authorize")?.trim() || "PENDING_AUTHORIZATION";
	const asJson = args.includes("--json");
	if (!approvedRevision || !/^[0-9a-f]{40}$/i.test(approvedRevision)) {
		console.error(
			"prepare-continuity-probe requires --approved-revision <full 40-hex commit SHA>",
		);
		return 2;
	}
	const operatorLinked =
		operatorId !== "PENDING_OPERATOR" &&
		authorizationReference !== "PENDING_AUTHORIZATION";
	const appData = process.env.APPDATA ?? "";
	const detectedPiPackage = appData
		? join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent")
		: "";
	const piPackageDir =
		getOpt(args, "--pi-package") ??
		(detectedPiPackage && existsSync(detectedPiPackage)
			? detectedPiPackage
			: "<PI_PACKAGE_DIR>");
	const spec = withIsolation(isolation, buildPodaEconomicContinuityProbeMissionSpec({
		verifierRepoRoot: verifierRepo,
		approvedRevisionRef: approvedRevision,
		approvedRevisionSha: approvedRevision,
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir,
		operatorId,
		authorizationReference,
		activation: null,
	}));
	mkdirSync(outputDir, { recursive: true });
	const missionFile = join(outputDir, `${PODA_ECONOMIC_CONTINUITY_MISSION_ID}.mission.json`);
	const activationFile = join(
		outputDir,
		`${PODA_ECONOMIC_CONTINUITY_MISSION_ID}.activation-template.json`,
	);
	const missionBytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
	writeFileSync(missionFile, missionBytes, "utf8");
	const missionSpecSha256 = sha256Bytes(missionBytes);
	const activationTemplate = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: PODA_ECONOMIC_CONTINUITY_POLICY,
		runId: "PENDING_RUN_ID",
		operatorId,
		authorizationReference,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: approvedRevision,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel: "PENDING_COMMANDCODE_ACCOUNT",
		credentialFingerprintSha256: "0".repeat(64),
		build: buildIdentityAsExpected(collectPodaBuildIdentity({ repoRoot: sourceRepo })),
		quotaSnapshot: null,
	});
	const activationBytes = Buffer.from(`${JSON.stringify(activationTemplate, null, 2)}\n`, "utf8");
	writeFileSync(activationFile, activationBytes, "utf8");
	const activationTemplateSha256 = sha256Bytes(activationBytes);
	const policySha256 = sha256Value(PODA_ECONOMIC_CONTINUITY_POLICY);
	const operatorArg = operatorLinked ? operatorId : "<OPERATOR_ID>";
	const authorizeArg = operatorLinked ? authorizationReference : "<AUTHORIZATION_REF>";
	const status = operatorLinked
		? "prepared_inactive_ready_for_activation"
		: "prepared_pending_operator_authorization";
	const plan = {
		schemaVersion: 1,
		missionId: PODA_ECONOMIC_CONTINUITY_MISSION_ID,
		status,
		objective: spec.missionContract.objective,
		operatorId,
		authorizationReference,
		operatorLinked,
		policy: PODA_ECONOMIC_CONTINUITY_POLICY,
		policySha256,
		budget: spec.missionContract.budget,
		budgetJustification:
			"Small independent two-turn/two-process continuity probe; economic pressure is experimentally induced by neutral assignment context retained with work unit 1 and evaluated at the dispatch boundary, not by a pre-write fixture read and not by natural discovery consumption. Reduced 50k gross / 15k new budget, 240s, 40 native events, $0, 1pp/0.5pp caps and 20/25 reserves stay below the observer mission budget while fitting unit 1 PART_A completion and a fresh checkpoint continuation.",
		pressureClassification: PODA_ECONOMIC_CONTINUITY_PRESSURE_CLASSIFICATION,
		approvalPhrase: PODA_ECONOMIC_CONTINUITY_APPROVAL_PHRASE,
		futureHumanAuthorizationRequired: true,
		outputLimit: {
			maxOutputTokensPerRequest: PODA_ECONOMIC_CONTINUITY_MAX_OUTPUT_TOKENS_PER_REQUEST,
			scope: "per_request_policy_ceiling_not_a_verified_model_capability",
		},
		reasoningProfile: {
			profileId: spec.executor.reasoning?.profileId ?? null,
			requestedEffort: spec.executor.reasoning?.requested.effort ?? null,
			requested: spec.executor.reasoning?.requested ?? null,
			capabilities: spec.executor.reasoning?.capabilities ?? null,
			pi: spec.executor.reasoning?.pi ?? null,
		},
		contextAdministration: spec.contextAdministration,
		workUnitPlan: {
			plannedTurns: spec.turns.length,
			maxAttempts: spec.supervisedCycle?.maxAttempts ?? spec.turns.length,
			strategy:
				"two planned responsibility fragments within reduced two-attempt budget; small initial write then incremental continuation; partial unit criteria separated from final acceptance; checkpoint continuity when current-session continuation is economically inadmissible",
			turns: spec.turns.map((turn, index) => ({
				workUnit: index + 1,
				workUnitId: turn.workUnitId ?? null,
				criterionRef: turn.criterionRef ?? null,
				responsibility: turn.responsibility ?? null,
				partialCriteriaIds: (turn.partialCriteria ?? []).map((criterion) => criterion.id),
				promptBytes: Buffer.byteLength(turn.prompt, "utf8"),
			})),
		},
		progressPreservation: {
			required: true,
			checkpointMechanism: "controller-owned selective continuity checkpoint + fresh-session CrossExecutorHandoffArtifact",
			engramBoundary: "no live Engram mounted in P07.5 worker; controller uses authorized local mission checkpoint and declares limitation",
		},
		acceptanceCriteria: spec.missionContract.acceptanceCriteria,
		task: {
			authorizedPaths: spec.missionContract.authorizedPaths,
			requiredFiles:
				spec.verification.criteria.requiredFiles?.map((file) => ({
					path: file.path,
					minBytes: file.minBytes ?? null,
					containsText: file.containsText ?? null,
				})) ?? [],
			workspaceFixtureFiles: Object.keys(
				spec.workspace.kind === "fixture" ? spec.workspace.initialFiles : {},
			),
			partialCriteriaByUnit: spec.turns.map((turn) => ({
				workUnitId: turn.workUnitId ?? null,
				criteria: turn.partialCriteria ?? [],
			})),
		},
		activationTemplateFile: activationFile,
		activationTemplateSha256,
		missionSpecSha256,
		definitiveHashes: {
			missionSpecSha256,
			activationTemplateSha256,
			policySha256,
			contractSha256: sha256Value(spec.missionContract),
			budgetSha256: sha256Value(spec.missionContract.budget),
			verifierArtifactSha256:
				spec.missionContract.independentVerifier.verifierArtifactSha256,
		},
		supervisedCycle: spec.supervisedCycle ?? null,
		offlineRehearsalNote:
			"The prepared economic-continuity probe uses real_provider and cannot run in offline mode; offline scenario coverage uses real Pi + Docker + simulated provider in focused/offline tests.",
		submitCommand: `node "${join(sourceRepo, "dist", "src", "cli.js")}" poda mission run --mission "${missionFile}" --authorize "${authorizeArg}" --operator "${operatorArg}" --authorization-file <AUTHORIZATION_FILE> --credential-stdin --follow`,
		specFile: missionFile,
		notExecuted: true,
	};
	const planFile = join(outputDir, `${PODA_ECONOMIC_CONTINUITY_MISSION_ID}.plan.json`);
	writeJson(planFile, plan);
	if (asJson) console.log(JSON.stringify(plan, null, 2));
	else {
		console.log(`Economic continuity probe contract prepared (NOT executed): ${planFile}`);
		console.log(`  mission: ${missionFile}`);
		console.log(`  status: ${status}`);
		console.log(`  budget: ${JSON.stringify(PODA_ECONOMIC_CONTINUITY_BUDGET)}`);
		console.log(`  approval phrase required later: ${plan.approvalPhrase}`);
		console.log(`  submit when authorized: ${plan.submitCommand}`);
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
	if (command === "prepare-reasoning-probe") return prepareReasoningProbeMission(args.slice(1));
	if (command === "prepare-continuity-probe") return prepareContinuityProbeMission(args.slice(1));
	if (command === "preflight") return preflightCommand(args.slice(1));
	if (command === "watch") return watchMission(args.slice(1));
	if (command === "status") return statusCommand(args.slice(1));
	console.error(`unknown mission command: ${command}`);
	printMissionHelp();
	return 2;
}
