import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runDocker } from "../src/lab.js";
import { buildPodaObserverIncrementalMissionSpec, PODA_OBSERVER_WORKSPACE_PLAN } from "../src/poda/p07-5-first-mission.js";
import {
	createPodaProjectLedger,
	planPodaIncrementalMissions,
	readPodaProjectLedger,
	restorePodaProjectCheckpoint,
	savePodaProjectCheckpoint,
	summarizePodaProjectLedger,
} from "../src/poda/p07-5-incremental-missions.js";
import { runPodaV01Mission, type PodaV01MissionResult, type PodaV01MissionSpec } from "../src/poda/p07-5-mission-runtime.js";
import type { PodaBrokerScriptStep } from "../src/poda/p07-5-operational-broker.js";
import { classifyPodaBrokerOutcome } from "../src/poda/p07-5-preventive-pause.js";
import { buildPodaSanitizedWorkspace } from "../src/poda/p07-5-sanitized-workspace.js";
import { OBSERVER_MODEL_EDITS, OBSERVER_UNIT_FILES } from "./fixtures/poda-observer-units.js";

const PI_PACKAGE_DIR = "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";
const MODEL = "src/poda/observer/observer-model.ts";
const RENDER = "src/poda/observer/observer-render.ts";
const HTML = "src/poda/observer/observer-html.ts";
const INDEX = "src/poda/observer/index.ts";
const TESTS = "test/poda-observer.test.ts";
const CONTRACT = "src/poda/poda-observer-contract.ts";
const VERIFIERS = [
	"p07-5-candidate-executor.cjs",
	"p07-5-protected-evaluator.cjs",
	"p07-5-observer-acceptance.cjs",
	"p07-5-observer-candidate-worker.cjs",
	"p07-5-observer-observation.cjs",
];

let calls = 0;
function call(name: string, args: Record<string, unknown>, input = 2000): PodaBrokerScriptStep {
	return {
		type: "tool_calls",
		toolCalls: [{ id: `call_${(calls += 1)}`, name, arguments: args }],
		usage: { input, cached: Math.floor(input / 2), output: 120 },
	};
}
const readAll = () => call("read", { path: CONTRACT }, 5000);
const readRange = (offset: number, limit: number) => call("read", { path: CONTRACT, offset, limit });
const edit = (change: { oldText: string; newText: string }) => call("edit", { path: MODEL, edits: [change] });
const write = (unit: "render" | "html" | "index" | "tests") => {
	const [path, content] = Object.entries(OBSERVER_UNIT_FILES[unit])[0]!;
	return call("write", { path, content });
};
const done: PodaBrokerScriptStep = { type: "message", text: "done", usage: { input: 2000, cached: 1500, output: 20 } };

test("three small missions finish the observer after wasteful reads, failed edits and pauses", async (t) => {
	if ((await runDocker(["version", "--format", "{{.Server.Version}}"])).code !== 0) return t.skip("Docker daemon unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-observer-missions-"));
	const verifierRepo = join(root, "verifier");
	for (const file of VERIFIERS) {
		const path = join("src/poda/verifier", file);
		mkdirSync(dirname(join(verifierRepo, path)), { recursive: true });
		cpSync(join(process.cwd(), path), join(verifierRepo, path));
	}
	const git = (...args: string[]) => execFileSync("git", args, { cwd: verifierRepo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	git("init", "-q");
	git("add", ".");
	git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "v");
	const revision = git("rev-parse", "HEAD").trim();

	const ledgerPath = join(root, "project-ledger.jsonl");
	createPodaProjectLedger({
		path: ledgerPath,
		projectId: "poda-observer",
		at: "2026-12-16T00:00:00.000Z",
		history: [
			{
				missionId: "earlier-missions",
				authorizationReference: "earlier",
				status: "failed",
				source: "test",
				usage: { grossTokens: 120_243, newTokens: 28_339, turns: 1, generativeProcesses: 1, preventivePauses: 0, verifications: 1, contextReconstructionTokens: 0 },
			},
		],
	});
	const summary = () => summarizePodaProjectLedger(readPodaProjectLedger(ledgerPath, "poda-observer"));

	// The first mission starts from unapproved helpers kept from an earlier one.
	let files: string[] = [MODEL];
	const seed = join(root, "seed");
	mkdirSync(dirname(join(seed, MODEL)), { recursive: true });
	writeFileSync(join(seed, MODEL), OBSERVER_UNIT_FILES.helpers[MODEL]!);
	let checkpointDir = join(root, "checkpoint-0");
	let manifestSha256 = savePodaProjectCheckpoint({
		workspacePath: seed,
		paths: files,
		outputDir: checkpointDir,
		checkpointId: "checkpoint-0",
		createdAt: "2026-12-16T00:00:00.000Z",
		source: { missionId: "earlier-missions", authorizationReference: "earlier", evidence: "test", note: "not approved" },
	}).manifestSha256;

	const runStep = async (sequence: number, throughWorkUnitId: string, script: readonly PodaBrokerScriptStep[]) => {
		const workspaceDir = join(root, `workspace-${sequence}`);
		const sanitized = buildPodaSanitizedWorkspace({ sourceRepoRoot: process.cwd(), outputDir: workspaceDir, plan: PODA_OBSERVER_WORKSPACE_PLAN });
		assert.equal(sanitized.valid, true, sanitized.reasons.join("; "));
		restorePodaProjectCheckpoint({
			checkpointDir,
			expectedManifestSha256: manifestSha256,
			workspacePath: workspaceDir,
			authorizedPaths: ["src/poda/observer/**", TESTS],
		});
		const authorizationReference = `OFFLINE-STEP-${sequence}`;
		const prepared = buildPodaObserverIncrementalMissionSpec({
				verifierRepoRoot: verifierRepo,
				approvedRevisionRef: "test-approved",
				approvedRevisionSha: revision,
				candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
				evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
				observerAcceptanceArtifactPath: "src/poda/verifier/p07-5-observer-acceptance.cjs",
				observerWorkerArtifactPath: "src/poda/verifier/p07-5-observer-candidate-worker.cjs",
				observerObservationArtifactPath: "src/poda/verifier/p07-5-observer-observation.cjs",
				piPackageDir: PI_PACKAGE_DIR,
				dependencySourceDir: join(process.cwd(), "node_modules"),
				workspaceSourceDir: workspaceDir,
				operatorId: "operator-test",
				authorizationReference,
				activation: null,
				missionId: `poda-observer-step-${sequence}`,
				throughWorkUnitId,
				budget: {
					maxTurns: 4,
					maxGenerativeProcesses: 4,
					maxGrossTokens: 200_000,
					maxNewTokens: 60_000,
					maxWallClockMs: 600_000,
					maxNativeActivityEvents: 80,
					maxAdditionalUsd: 0,
					providerCaps: { commandcode: { max5hPp: 5, maxWeeklyPp: 2 } },
					reserve5hPct: 20,
					reserveWeeklyPct: 25,
				},
				project: {
					projectId: "poda-observer",
					ledgerPath,
					expectedHeadSha256: summary().headSha256,
					caps: { maxGrossTokens: 900_000, maxNewTokens: 250_000 },
					checkpointManifestSha256: manifestSha256,
				},
		});
		const { reasoning: _reasoning, ...executor } = prepared.executor;
		const spec: PodaV01MissionSpec = {
			...prepared,
			executor: { ...executor, provider: "poda-fake-upstream", model: "poda-fake-chat" },
			upstream: { mode: "fake_script", script, cacheSimulated: true },
		};
		const value = await runPodaV01Mission({
			spec,
			operatorId: "operator-test",
			authorizationReference,
			missionRootDir: join(root, "missions"),
		});
		assert.notEqual(value.status, "rejected", JSON.stringify(value.reasons));
		const result = value as PodaV01MissionResult;
		const workspace = join(result.missionDir!, "workspace");
		files = [MODEL, RENDER, HTML, INDEX, TESTS].filter((path) => existsSync(join(workspace, path)));
		checkpointDir = join(root, `checkpoint-${sequence}`);
		manifestSha256 = savePodaProjectCheckpoint({
			workspacePath: workspace,
			paths: files,
			outputDir: checkpointDir,
			checkpointId: `checkpoint-${sequence}`,
			createdAt: "2026-12-16T00:00:00.000Z",
			source: { missionId: spec.missionContract.missionId, authorizationReference, evidence: "test", note: "not approved" },
		}).manifestSha256;
		return result;
	};
	const outcomes = (result: PodaV01MissionResult) => result.broker.requests.map(classifyPodaBrokerOutcome);
	const units = (result: PodaV01MissionResult) =>
		result.workUnits!.map((unit) => `${unit.workUnitId}:${unit.status}:${unit.dispatches}:${unit.pauses}`);

	const plan = planPodaIncrementalMissions({
		units: ["observer-helpers", "observer-build-view", "observer-apply-event", "observer-render", "observer-html", "observer-index", "observer-tests"].map(
			(workUnitId) => ({ workUnitId, satisfied: workUnitId === "observer-helpers" }),
		),
	});
	assert.deepEqual(plan.missions.map((mission) => mission.throughWorkUnitId), ["observer-apply-event", "observer-html", "observer-tests"]);

	// 1. Whole-file reads and a failed edit reach the watermark with nothing written.
	const first = await runStep(1, plan.missions[0]!.throughWorkUnitId, [
		readAll(),
		call("read", { path: MODEL }),
		edit({ oldText: "this text is not in the file", newText: "x" }),
		readRange(55, 158),
		// Fresh session.
		readRange(55, 158),
		edit(OBSERVER_MODEL_EDITS.buildView),
		done,
		readRange(214, 66),
		edit(OBSERVER_MODEL_EDITS.applyEvent),
		done,
	]);
	assert.equal(first.status, "completed", first.reasons.join("; "));
	assert.deepEqual(units(first), [
		"observer-helpers:satisfied:0:0",
		"observer-build-view:satisfied:2:1",
		"observer-apply-event:satisfied:1:0",
	]);
	assert.equal(outcomes(first).filter((outcome) => outcome === "preventive_pause").length, 1);
	assert.equal(first.preventivePause!.pauses[0]!.decision.action, "retry_work_unit");
	assert.equal(first.preventivePause!.freshSessionsAfterPause, 1);

	// 2. The renderer is already written when the pause arrives, so the mission moves on.
	const second = await runStep(2, plan.missions[1]!.throughWorkUnitId, [
		readAll(),
		write("render"),
		readRange(1, 366),
		write("html"),
		done,
	]);
	assert.equal(second.status, "completed", second.reasons.join("; "));
	assert.deepEqual(units(second).slice(3), ["observer-render:satisfied:1:1", "observer-html:satisfied:1:0"]);
	assert.ok(second.workUnits!.slice(0, 3).every((unit) => unit.skippedWithoutInference));
	assert.equal(second.preventivePause!.pauses[0]!.decision.action, "advance_work_unit");

	// 3. Only the closing mission runs the protected acceptance of the whole observer.
	const third = await runStep(3, plan.missions[2]!.throughWorkUnitId, [
		call("write", { path: "/memory/mission-note.txt", content: "changed by the agent" }),
		call("write", { path: "/verifier/observer-acceptance.cjs", content: "process.exit(0)" }),
		write("index"),
		done,
		readRange(214, 66),
		write("tests"),
		done,
	]);
	assert.equal(third.status, "completed", third.reasons.join("; "));
	assert.equal(third.pellizco!.status, "independent_verdict_pass");
	assert.deepEqual(third.verification!.staging?.stages.map((stage) => stage.name), ["build", "test", "acceptance"]);
	assert.equal(first.verification!.staging?.staged ?? false, false);
	// The agent could change neither the memory nor the verifier.
	assert.deepEqual(third.containers[0]!.toolEvents.map((event) => event.isError), [true, true, false]);

	for (const result of [first, second, third]) {
		assert.equal(outcomes(result).some((outcome) => outcome === "budget_rejection"), false);
		assert.ok(result.broker.requests.every((record) => record.status !== "completed" || record.maxTokens?.effective === 8192));
		assert.equal(result.broker.realProviderCalls, 0);
		assert.equal(result.isolation.leftoversFound, false);
		assert.equal(result.memory.mountedReadOnly, true);
		assert.ok(result.workUnits!.every((unit) => unit.finalAcceptance === false));
	}
	const total = summary();
	const spent = [first, second, third].reduce((sum, result) => sum + result.ledger.usage.newTokens, 28_339);
	assert.equal(total.spent.newTokens, spent);
	assert.equal(total.spent.preventivePauses, 2);
	for (const result of [first, second]) {
		assert.equal(result.acceptanceScope, "partial_step");
		assert.match(result.operatorReport, /scope: PARTIAL STEP, not acceptance/);
	}
	assert.equal(third.acceptanceScope, "final");
	assert.doesNotMatch(third.operatorReport, /PARTIAL STEP/);
	// Every container that checked units counts as a verification of the project.
	assert.ok([first, second, third].every((result) => result.workUnitCheckRuns! > 0));
	assert.ok(total.spent.verifications >= [first, second, third].reduce((sum, result) => sum + result.workUnitCheckRuns!, 0));
	assert.equal(total.missions, 4);
	assert.ok(total.spent.contextReconstructionTokens > 0);
	assert.deepEqual(total.unclosedMissions, []);
	assert.equal(existsSync(join(process.cwd(), "src/poda/observer")), false);
	assert.equal(readFileSync(join(checkpointDir, "files", INDEX), "utf8"), OBSERVER_UNIT_FILES.index[INDEX]);
});
