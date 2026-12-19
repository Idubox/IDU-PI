#!/usr/bin/env node
/**
 * Prepares the observer as small missions. It never launches a mission, calls a
 * provider or creates an authorization: what it writes stays inactive until the
 * operator authorizes that exact file.
 *
 *   init-ledger --ledger <file>
 *       Starts the cumulative ledger with what R3 to R6 spent.
 *   prepare --approved-revision <sha40> --checkpoint <dir> --checkpoint-sha256 <sha>
 *           --ledger <file> --cap-gross <n> --cap-new <n> --operator <id> --authorize <ref> --output <dir>
 *           [--raise-cap-authorization <ref>]
 *           [--failed-mission-dir <dir> --diagnosis <cause> --plan-change <text>]   required after a mission that did not finish
 *           [--units-per-mission 2] [--max-turns 4] [--max-gross 200000] [--max-new 60000]
 *       Checks every unit of the checkpoint without inference, plans the pending
 *       ones and writes the next mission.
 *   checkpoint --mission-dir <dir> --output <dir>
 *       Keeps the work of a finished mission as unapproved input for the next one.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const load = (name) => import(new URL(`../../dist/src/poda/${name}.js`, import.meta.url).href);
const { buildPodaObserverIncrementalMissionSpec, PODA_OBSERVER_AUTHORIZED_PATHS, PODA_OBSERVER_POLICY, PODA_OBSERVER_REQUIRED_FILES, PODA_OBSERVER_WORKSPACE_PLAN } =
	await load("p07-5-first-mission");
const missions = await load("p07-5-incremental-missions");
const { PODA_OBSERVER_UNIT_CHECKS } = await load("p07-5-observer-unit-checks");
const { runPodaWorkUnitModuleChecks } = await load("p07-5-work-unit-check");
const { buildPodaSanitizedWorkspace } = await load("p07-5-sanitized-workspace");
const { buildPodaLiveActivationTemplate } = await load("p07-5-live-readiness");
const { buildIdentityAsExpected, collectPodaBuildIdentity } = await load("p07-5-build-identity");

const PROJECT_ID = "poda-observer";
const [command, ...args] = process.argv.slice(2);
const option = (name) => {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
};
const required = (name) => {
	const value = option(name)?.trim();
	if (!value || value.startsWith("--")) throw new Error(`${command} needs ${name}`);
	return value;
};
const number = (name, fallback) => {
	const value = Number(option(name) ?? fallback);
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
	return value;
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

// Figures of the preserved mission-result.json of each real mission.
const HISTORY = [
	["r3", "PODA-SELFDEV-OBSERVER-003", 80_286, 15_390, 8, 8],
	["r4", "PODA-SELFDEV-OBSERVER-004", 38_094, 26_958, 2, 2],
	["r5", "PODA-SELFDEV-OBSERVER-005", 65_417, 32_905, 1, 1],
	["r6", "PODA-SELFDEV-OBSERVER-006", 120_243, 28_339, 1, 1],
].map(([run, authorizationReference, grossTokens, newTokens, turns, verifications]) => ({
	missionId: `poda-first-selfdev-readonly-observer/${run}`,
	authorizationReference,
	status: "failed",
	source: `preserved-${run} mission-result.json, ledger.usage`,
	usage: {
		grossTokens,
		newTokens,
		turns,
		generativeProcesses: turns,
		preventivePauses: 0,
		verifications,
		contextReconstructionTokens: 0,
	},
}));

function initLedger() {
	const path = resolve(required("--ledger"));
	const entries = missions.createPodaProjectLedger({
		path,
		projectId: PROJECT_ID,
		at: new Date().toISOString(),
		history: HISTORY,
	});
	return { ledger: path, ...missions.summarizePodaProjectLedger(entries) };
}

/** Ties the new plan to the files of the mission that did not finish. The admission reads them again. */
function replanAfter(last, plan) {
	if (!last || last.status === "completed") return null;
	const failedDir = resolve(required("--failed-mission-dir"));
	// A mission can stay open in the ledger and still have its result.
	const crashed = last.status === "unclosed" && !existsSync(join(failedDir, "mission-result.json"));
	return missions.podaReplanFor({
		...plan,
		evidencePath: join(failedDir, crashed ? "journal.jsonl" : "mission-result.json"),
		checkpointPath: crashed ? null : join(resolve(required("--checkpoint")), "checkpoint.json"),
		diagnosis: { cause: required("--diagnosis"), change: required("--plan-change") },
	});
}

async function prepare() {
	const outputDir = resolve(required("--output"));
	if (existsSync(outputDir)) throw new Error(`output already exists: ${outputDir}`);
	const approvedRevision = required("--approved-revision");
	if (!/^[0-9a-f]{40}$/i.test(approvedRevision)) throw new Error("--approved-revision must be a full commit SHA");
	const operatorId = required("--operator");
	const authorizationReference = required("--authorize");
	const ledgerPath = resolve(required("--ledger"));
	const checkpointManifestSha256 = required("--checkpoint-sha256");
	const dependencySourceDir = resolve(option("--dependencies") ?? join(repoRoot, "node_modules"));
	const piPackageDir = resolve(
		option("--pi-package") ?? join(process.env.APPDATA ?? "", "npm/node_modules/@earendil-works/pi-coding-agent"),
	);

	const workspace = buildPodaSanitizedWorkspace({
		sourceRepoRoot: repoRoot,
		outputDir: join(outputDir, "workspace"),
		plan: PODA_OBSERVER_WORKSPACE_PLAN,
	});
	if (!workspace.valid) throw new Error(`workspace refused: ${workspace.reasons.join("; ")}`);
	const checkpoint = missions.restorePodaProjectCheckpoint({
		checkpointDir: resolve(required("--checkpoint")),
		expectedManifestSha256: checkpointManifestSha256,
		workspacePath: workspace.outputDir,
		authorizedPaths: PODA_OBSERVER_AUTHORIZED_PATHS,
	});

	const results = await runPodaWorkUnitModuleChecks({
		checks: Object.values(PODA_OBSERVER_UNIT_CHECKS).flat(),
		workspacePath: workspace.outputDir,
		dependencySourceDir,
		evidenceDir: join(outputDir, "unit-checks"),
	});
	const units = Object.entries(PODA_OBSERVER_UNIT_CHECKS).map(([workUnitId, checks]) => {
		const own = checks.map((check) => results.find((result) => result.checkId === check.id));
		if (own.some((result) => !result?.conclusive)) throw new Error(`unit ${workUnitId} could not be checked`);
		return { workUnitId, satisfied: own.every((result) => result.passed) };
	});
	const plan = missions.planPodaIncrementalMissions({ units, unitsPerMission: number("--units-per-mission", 2) });
	const next = plan.missions[0];
	if (!next) return { status: "nothing_pending", ...plan };

	const entries = missions.readPodaProjectLedger(ledgerPath, PROJECT_ID);
	const ledger = missions.summarizePodaProjectLedger(entries);
	const missionId = `poda-observer-through-${next.throughWorkUnitId.replace(/^observer-/, "")}`;
	const maxTurns = number("--max-turns", 4);
	const budget = {
		maxTurns,
		maxGenerativeProcesses: maxTurns,
		maxGrossTokens: number("--max-gross", 200_000),
		maxNewTokens: number("--max-new", 60_000),
		maxWallClockMs: 900_000,
		maxNativeActivityEvents: 120,
		maxAdditionalUsd: 0,
		providerCaps: { commandcode: { max5hPp: 5, maxWeeklyPp: 2 } },
		reserve5hPct: 20,
		reserveWeeklyPct: 25,
	};
	const project = {
		projectId: PROJECT_ID,
		ledgerPath,
		expectedHeadSha256: ledger.headSha256,
		caps: { maxGrossTokens: number("--cap-gross"), maxNewTokens: number("--cap-new") },
		capsRaiseAuthorizationReference: option("--raise-cap-authorization") ?? null,
		checkpointManifestSha256,
		replan: replanAfter(ledger.lastMission, { entries, missionId, budget, checkpointManifestSha256 }),
	};
	const refused = missions.evaluatePodaProjectAdmission({ link: project, missionId, authorizationReference, budget });
	if (refused.length > 0) throw new Error(refused.join("; "));

	const verifier = (name) => `src/poda/verifier/${name}.cjs`;
	const spec = buildPodaObserverIncrementalMissionSpec({
		verifierRepoRoot: repoRoot,
		approvedRevisionRef: approvedRevision,
		approvedRevisionSha: approvedRevision,
		candidateExecutorArtifactPath: verifier("p07-5-candidate-executor"),
		evaluatorArtifactPath: verifier("p07-5-protected-evaluator"),
		observerAcceptanceArtifactPath: verifier("p07-5-observer-acceptance"),
		observerWorkerArtifactPath: verifier("p07-5-observer-candidate-worker"),
		observerObservationArtifactPath: verifier("p07-5-observer-observation"),
		piPackageDir,
		dependencySourceDir,
		workspaceSourceDir: workspace.outputDir,
		operatorId,
		authorizationReference,
		activation: null,
		missionId,
		throughWorkUnitId: next.throughWorkUnitId,
		budget,
		project,
	});
	const missionFile = join(outputDir, "mission.json");
	const missionText = json(spec);
	writeFileSync(missionFile, missionText);
	const activationFile = join(outputDir, "activation-template.json");
	writeFileSync(
		activationFile,
		json(
			buildPodaLiveActivationTemplate({
				missionContract: spec.missionContract,
				policy: PODA_OBSERVER_POLICY,
				runId: "PENDING_RUN_ID",
				operatorId,
				authorizationReference,
				approvedRevisionRef: approvedRevision,
				approvedRevisionSha: approvedRevision,
				verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
				accountLabel: "PENDING_COMMANDCODE_ACCOUNT",
				credentialFingerprintSha256: "0".repeat(64),
				build: buildIdentityAsExpected(collectPodaBuildIdentity({ repoRoot })),
				quotaSnapshot: null,
			}),
		),
	);
	const report = {
		schemaVersion: 1,
		status: "prepared_inactive_requires_operator_authorization",
		missionFile,
		missionSha256: sha256(missionText),
		activationTemplateFile: activationFile,
		checkpoint: { checkpointId: checkpoint.checkpointId, status: checkpoint.status, files: checkpoint.files },
		alreadySatisfied: plan.alreadySatisfied,
		missions: plan.missions,
		budget,
		project: { committed: ledger.committed, caps: project.caps, missionsSoFar: ledger.missions },
		// Reserved for the operator to see. Nothing here changes a budget or the ceiling.
		capacity: missions.evaluatePodaProjectCapacity({
			committed: ledger.committed,
			caps: project.caps,
			nextBudget: budget,
			futureMissions: plan.missions.length - 1,
		}),
		preventivePause: {
			profileId: spec.preventivePause.profileId,
			authorizedMaxBodyBytes: spec.preventivePause.authorizedMaxBodyBytes,
			watermarks: Object.fromEntries(
				Object.entries(spec.preventivePause.byWorkUnit).map(([id, values]) => [id, values.bodyWatermarkBytes]),
			),
		},
	};
	writeFileSync(join(outputDir, "plan.json"), json(report));
	return report;
}

function saveCheckpoint() {
	const missionDir = resolve(required("--mission-dir"));
	const outputDir = resolve(required("--output"));
	const result = JSON.parse(readFileSync(join(missionDir, "mission-result.json"), "utf8"));
	const workspacePath = join(missionDir, "workspace");
	const saved = missions.savePodaProjectCheckpoint({
		workspacePath,
		paths: PODA_OBSERVER_REQUIRED_FILES.map((file) => file.path).filter((path) => existsSync(join(workspacePath, path))),
		outputDir,
		checkpointId: `${result.missionId}-${result.status}`,
		createdAt: new Date().toISOString(),
		source: {
			missionId: result.missionId,
			authorizationReference: result.authorization.authorizationReference,
			evidence: missions.podaCheckpointEvidence(sha256(readFileSync(join(missionDir, "mission-result.json")))),
			note: `Not approved. The mission ended as ${result.status}; reuse only as untrusted input.`,
		},
	});
	return { checkpointDir: outputDir, manifestSha256: saved.manifestSha256, files: saved.checkpoint.files };
}

const actions = { "init-ledger": initLedger, prepare, checkpoint: saveCheckpoint };
try {
	if (!actions[command]) throw new Error(`use one of: ${Object.keys(actions).join(", ")}`);
	console.log(json(await actions[command]()).trimEnd());
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
}
