import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { PODA_WORKSPACE_NOTE_BYTES } from "../src/poda/p07-5-working-context.js";
import { STEP_03, STEP_03_RENDERER, STEP_03_REPAIR, step03Script } from "./fixtures/poda-observer-step-03.js";
import {
	STEP_04,
	STEP_04_HTML,
	STEP_04_HTML_PANEL,
	STEP_04_HTML_REPAIR,
	STEP_04_MODEL_BUILD_REPAIR,
	STEP_04_MODEL_EVENT_REPAIR,
	step04Script,
} from "./fixtures/poda-observer-step-04.js";
import { STEP_05, step05Script, STEP_05_HTML_AGENTS, STEP_05_HTML_JOINED } from "./fixtures/poda-observer-step-05.js";
import { OBSERVER_MODEL_EDITS, OBSERVER_UNIT_FILES } from "./fixtures/poda-observer-units.js";
import { podaDockerProbe } from "./poda-docker-probe.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

const PI_PACKAGE_DIR = (() => {
	try {
		return resolvePilotsPiPackageDir();
	} catch {
		return "<PI_PACKAGE_DIR>";
	}
})();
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

/** A project that starts from unapproved helpers, with its ledger and one mission per call of `runStep`. */
async function observerProject(modelBytes = 0, model: string = OBSERVER_UNIT_FILES.helpers[MODEL]!, renderer: string | null = null, html: string | null = null) {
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
	const padding = modelBytes - Buffer.byteLength(model) - 4;
	writeFileSync(join(seed, MODEL), padding > 0 || modelBytes === 0 ? `${model}// ${"x".repeat(Math.max(0, padding)).replace(/x{73}/g, (text) => `${text.slice(4)}\n// `)}\n` : model);
	for (const [path, source] of [[RENDER, renderer], [HTML, html]] as const) {
		if (source === null) continue;
		writeFileSync(join(seed, path), source);
		files.push(path);
	}
	let checkpointDir = join(root, "checkpoint-0");
	let manifestSha256 = savePodaProjectCheckpoint({
		workspacePath: seed,
		paths: files,
		outputDir: checkpointDir,
		checkpointId: "checkpoint-0",
		createdAt: "2026-12-16T00:00:00.000Z",
		source: { missionId: "earlier-missions", authorizationReference: "earlier", evidence: "test", note: "not approved" },
	}).manifestSha256;

	const runStep = async (sequence: number, throughWorkUnitId: string, script: readonly PodaBrokerScriptStep[], maxNewTokens = 60_000) => {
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
					maxNewTokens,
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
	return { runStep, summary, checkpointDir: () => checkpointDir };
}

const dockerMissing = async () => (await podaDockerProbe()).code !== 0;
const outcomes = (result: PodaV01MissionResult) => result.broker.requests.map(classifyPodaBrokerOutcome);
const units = (result: PodaV01MissionResult) =>
	result.workUnits!.map((unit) => `${unit.workUnitId}:${unit.status}:${unit.dispatches}:${unit.pauses}`);

test("three small missions finish the observer after wasteful reads, failed edits and pauses", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep, summary, checkpointDir } = await observerProject();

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
	assert.equal(readFileSync(join(checkpointDir(), "files", INDEX), "utf8"), OBSERVER_UNIT_FILES.index[INDEX]);
});

/** The reads that the real session made in observer step 01, in the same order. */
const step01Reads = () => [
	readRange(55, 158),
	call("read", { path: MODEL }),
	readRange(1, 60),
	readRange(212, 199),
];

test("the reads of observer step 01 now reach the write, and the pause that follows finds the unit done", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	// The size that the file had in that run.
	const { runStep } = await observerProject(5_358);
	const result = await runStep(1, "observer-apply-event", [
		...step01Reads(),
		edit(OBSERVER_MODEL_EDITS.buildView),
		// Fresh session for the next unit, with its context in the prompt.
		edit(OBSERVER_MODEL_EDITS.applyEvent),
		done,
	]);
	assert.equal(result.status, "completed", result.reasons.join("; "));
	// The request that was paused at 32768 bytes is the one that writes now.
	const largest = Math.max(...result.broker.requests.filter((record) => classifyPodaBrokerOutcome(record) === "admitted_request").map((record) => record.bodyBytes ?? 0));
	const { policies } = result.preventivePause!;
	const policy = policies.find((entry) => entry.workUnitId === "observer-build-view")!;
	assert.ok(largest > 32_768 && largest <= policy.bodyWatermarkBytes.value!, `largest admitted body ${largest}`);
	assert.equal(policy.bodyWatermarkBytes.scope, "work_unit");
	assert.deepEqual(units(result), ["observer-helpers:satisfied:0:0", "observer-build-view:satisfied:1:1", "observer-apply-event:satisfied:1:0"]);
	assert.equal(result.preventivePause!.pauses[0]!.decision.action, "advance_work_unit");
	assert.deepEqual(result.containers.map((turn) => turn.toolEvents.map((event) => event.toolName)), [["read", "read", "read", "read", "edit"], ["edit"]]);
	assert.equal(result.verificationScopes!.workUnits.status, "passed");
	assert.equal(result.verificationScopes!.fullAcceptance.status, "not_evaluated");
});

test("a renderer paused halfway is finished in a fresh session, and a closing request over the budget does not fail finished work", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await observerProject(0, OBSERVER_UNIT_FILES.applyEvent[MODEL]);
	const renderer = OBSERVER_UNIT_FILES.render[RENDER]!;
	const agents = renderer.slice(renderer.indexOf("\tfor (const agent of"), renderer.indexOf("\tfor (const entry of"));
	const STAGE = "\t// next stage\n";
	const page = OBSERVER_UNIT_FILES.html[HTML]!;
	const result = await runStep(2, "observer-html", [
		readAll(),
		call("write", { path: RENDER, content: renderer.replace(agents, () => STAGE) }),
		readRange(1, 366),
		// Fresh session: the unfinished file came with the prompt, so it is edited without a read.
		call("edit", { path: RENDER, edits: [{ oldText: STAGE, newText: agents }] }),
		done,
		{
			...call("write", { path: HTML, content: `${page}// ${"x".repeat(12_000)}\n` }),
			usage: { input: 12_000, cached: 0, output: 3_400 },
		} as PodaBrokerScriptStep,
		done,
	]);
	assert.equal(result.status, "completed", result.reasons.join("; "));
	assert.deepEqual(units(result).slice(3), ["observer-render:satisfied:2:1", "observer-html:satisfied:1:1"]);
	const [halfway, closing] = result.preventivePause!.pauses;
	assert.equal(halfway!.decision.action, "retry_work_unit");
	assert.deepEqual(result.containers.map((turn) => turn.toolEvents.map((event) => [event.toolName, event.isError])).slice(0, 2), [
		[["read", false], ["write", false], ["read", false]],
		[["edit", false]],
	]);
	// The whole file was written and checked, and the next request did not fit the budget any more.
	const last = result.broker.requests.at(-1)!;
	assert.deepEqual([last.status, last.preventivePause?.budgetAdmissible], ["paused", false]);
	assert.ok((last.bodyBytes ?? 0) + result.ledger.usage.newTokens > 60_000);
	assert.equal(closing!.request.bodyBytes, last.bodyBytes);
	assert.equal(outcomes(result).includes("budget_rejection"), false);
	assert.ok(result.ledger.usage.newTokens < 60_000);
});

test("a closing request that the budget rejects fails a mission with unfinished work and not one that met every criterion", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const renderer = OBSERVER_UNIT_FILES.render[RENDER]!;
	const run = async (content: string) => {
		const { runStep } = await observerProject(0, OBSERVER_UNIT_FILES.applyEvent[MODEL]);
		return runStep(2, "observer-render", [
			{
				...call("write", { path: RENDER, content: `${content}// ${"x".repeat(12_000)}\n` }),
				// After this answer not even a session as small as the one that sent it fits the budget.
				usage: { input: 44_000, cached: 0, output: 3_400 },
			} as PodaBrokerScriptStep,
			done,
		]);
	};
	const finished = await run(renderer);
	assert.equal(finished.status, "completed", finished.reasons.join("; "));
	const unfinished = await run(renderer.replace("export function renderObserverTerminal", "export function other"));
	assert.equal(unfinished.status, "failed");
	assert.ok(unfinished.reasons.includes("broker rejected request: budget_exceeded"));
	for (const result of [finished, unfinished]) {
		// The rejection stays in the evidence, and nothing was sent or charged for it.
		assert.deepEqual(outcomes(result), ["admitted_request", "budget_rejection"]);
		assert.equal(result.ledger.usage.newTokens, 47_400);
		const events = readFileSync(join(result.missionDir!, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const unsent = events.filter((event) => event.type === "closing_request_not_sent").map((event) => event.data.brokerRequestId);
		assert.deepEqual(unsent, result === finished ? [result.broker.requests.at(-1)!.requestId] : []);
	}
});

test("after a pause the next session receives the context, writes without reading again and keeps the evidence", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await observerProject();
	const result = await runStep(1, "observer-build-view", [
		...step01Reads(),
		readAll(),
		// Fresh session: no read is needed.
		edit(OBSERVER_MODEL_EDITS.buildView),
		done,
	]);
	assert.equal(result.status, "completed", result.reasons.join("; "));
	const [pause] = result.preventivePause!.pauses;
	assert.ok(pause!.readProgress.newLines > 0 && pause!.readProgress.redundantLines > 400);
	const [strategy] = result.preventivePause!.strategyEvaluations;
	assert.deepEqual([strategy!.proceed, strategy!.usefulAction], [true, "reachable"]);
	assert.ok(strategy!.actionBodyBytes! < pause!.request.bodyBytes!);
	const [, fresh] = result.containers;
	assert.deepEqual(fresh!.toolEvents.map((event) => event.toolName), ["edit"]);
	const firstId = result.turns[1]!.requestTelemetry![0]!.brokerRequestId;
	const first = result.broker.requests.find((record) => record.requestId === firstId)!;
	assert.ok(Math.abs(first.bodyBytes! - strategy!.actionBodyBytes!) / first.bodyBytes! < 0.15, `${first.bodyBytes} B, expected ${strategy!.actionBodyBytes} B`);
	const journal = readFileSync(result.journalPath!, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });
	const recovered = journal.find((event) => event.type === "recovered_context")!.data as {
		readBy: string;
		excerpts: { path: string; fileSha256: string; alreadyReadInThisMission: boolean; text?: string }[];
	};
	assert.equal(recovered.readBy, "controller");
	assert.deepEqual(recovered.excerpts.map((excerpt) => [excerpt.path, excerpt.alreadyReadInThisMission]), [[CONTRACT, true], [MODEL, true]]);
	assert.ok(recovered.excerpts.every((excerpt) => /^[0-9a-f]{64}$/.test(excerpt.fileSha256) && excerpt.text === undefined));
	// The handoff names only what this unit misses.
	const prompt = readFileSync(result.contextAdministration!.checkpoints[0]!.file!, "utf8");
	assert.doesNotMatch(prompt, /applyJournalEvent: /);
});

const journalOf = (result: PodaV01MissionResult) =>
	readFileSync(result.journalPath!, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; data: Record<string, any> });
const repairCall = (extra = ""): PodaBrokerScriptStep => ({
	...call("edit", { path: RENDER, edits: STEP_03_REPAIR.map((change, index) => (index === 0 ? { ...change, newText: change.newText + extra } : change)) }),
	usage: { input: 6_000, cached: 0, output: 1_200 },
}) as PodaBrokerScriptStep;
const htmlCall = (): PodaBrokerScriptStep => ({ ...write("html"), usage: { input: 7_000, cached: 0, output: 2_600 } }) as PodaBrokerScriptStep;
/** Sessions in the order they started. */
const sessionFiles = (result: PodaV01MissionResult) => readdirSync(join(result.missionDir!, "pi-session")).sort();
/** The first request of a turn, as the broker received it. */
const firstRequestOf = (result: PodaV01MissionResult, turn: number) => {
	const id = result.turns[turn]!.requestTelemetry![0]!.brokerRequestId;
	return result.broker.requests.find((record) => record.requestId === id)!;
};

test("the trajectory of observer step 03 is repeated and its recovery now finishes the renderer", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await observerProject(0, OBSERVER_UNIT_FILES.applyEvent[MODEL]);
	const result = await runStep(2, "observer-html", [...step03Script(), repairCall(), done]);

	// The same refused calls, the same pause and the same defects as in the real mission.
	const first = result.containers[0]!.toolEvents;
	assert.deepEqual(first.map((event) => [event.toolName, event.isError]), STEP_03.requests.slice(0, 5).flatMap((request) => request.toolCalls.map((entry) => [entry.name, entry.isError])));
	assert.match(first.at(-1)!.error!, /Could not find the exact text/);
	const pause = result.preventivePause!.pauses[0]!;
	assert.deepEqual([pause.request.triggers, pause.request.budgetAdmissible], [["output_floor"], false]);
	assert.ok(Math.abs(pause.request.bodyBytes! - STEP_03.pausedBodyBytes) < 2_000, `${pause.request.bodyBytes} B`);
	const journal = journalOf(result);
	const checked = journal.find((event) => event.type === "partial_criteria_verified")!;
	assert.match(JSON.stringify(checked.data), /TS2345 line 14[\s\S]*TS2345 line 15/);

	// The recovery: an edit, with its own floor and only what the defects need.
	const [strategy] = result.preventivePause!.strategyEvaluations;
	assert.deepEqual([strategy!.operation, strategy!.minimumUsefulOutputTokens, strategy!.proceed], ["localized_edit", 2_048, true]);
	assert.ok(strategy!.actionBodyBytes! < 26_000, `${strategy!.actionBodyBytes} B`);
	const recovered = journal.find((event) => event.type === "recovered_context")!.data;
	assert.equal(recovered.excerpts[0].path, RENDER);
	const contractLines = recovered.excerpts.slice(1).reduce((sum: number, entry: { firstLine: number; lastLine: number }) => sum + entry.lastLine - entry.firstLine + 1, 0);
	assert.ok(contractLines < 120, `${contractLines} lines of contract`);

	// Administration, strategy and broker speak of the same request with the same floor.
	const decision = journal.filter((event) => event.type === "context_admin_decision")[1]!.data;
	assert.equal(decision.freshRequestBytes, strategy!.actionBodyBytes);
	assert.equal(decision.reducedContext.admission.admissibleOutputTokens, strategy!.outputAtActionTokens);
	assert.equal(decision.usefulOutputTokens, strategy!.minimumUsefulOutputTokens);
	const released = journal.filter((event) => event.type === "preventive_policy_released").map((event) => event.data.policy);
	assert.deepEqual([released[1].policyId, released[1].minimumUsefulOutputTokens.value], ["unit-4-localized_edit", 2_048]);
	const fresh = firstRequestOf(result, 1);
	assert.ok(Math.abs(fresh.bodyBytes! - strategy!.actionBodyBytes!) < 600, `${fresh.bodyBytes} B, expected ${strategy!.actionBodyBytes} B`);

	// What the model is told.
	const prompt = readFileSync(join(result.missionDir!, "pi-session", sessionFiles(result)[1]!), "utf8");
	for (const text of ["its old text has", "Type 'boolean' is not assignable to type 'true'", "line 14 of the file is:", "sideCards[].lines[]"]) assert.ok(prompt.includes(text), text);

	// The renderer is done. What step 03 had spent leaves no room to build the HTML:
	// the mission stops before it sends a request that the broker would have to refuse.
	assert.equal(units(result)[3], "observer-render:satisfied:2:1");
	assert.deepEqual([result.workUnits![4]!.dispatches, result.status, result.supervisedCycle!.stopReason], [0, "failed", "context_administration_stop"]);
	assert.equal(outcomes(result).includes("budget_rejection"), false);
	assert.ok(result.ledger.usage.newTokens < 30_000, `${result.ledger.usage.newTokens}`);

	// The ledger keeps the functional errors and says what closed each one.
	const errors = result.causalRecoveryLedger!.errors;
	const of = (kind: string) => errors.filter((error) => error.kind === kind);
	assert.deepEqual(of("tool_call_refused").map((error) => [error.requestOrdinal, /^\w+/.exec(error.reason!)![0]]), [[3, "read"], [5, "edit"]]);
	assert.ok(of("work_unit_defect").length >= 4);
	assert.ok(of("work_unit_defect").every((error) => error.status === "recovery_verified" && error.linkedEvidence.independentEvidenceRefs[0] === "work-unit-check:attempt-2"));
	assert.match(result.operatorReport, /causal: errors=\d+ \(unit defects=[1-9]\d* refused tools=2\)/);
});

test("a mission that starts from the checkpoint of step 03 receives the file and its defects, and the next unit gets its own session", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await observerProject(0, OBSERVER_UNIT_FILES.applyEvent[MODEL], STEP_03_RENDERER);
	// A longer session: with the contract that the HTML needs it would pass the watermark.
	const longer = repairCall(`\n// ${"x".repeat(3_000)}`);
	const result = await runStep(2, "observer-html", [longer, done, htmlCall(), done]);
	assert.equal(result.status, "completed", result.reasons.join("; "));
	assert.deepEqual(units(result).slice(3), ["observer-render:satisfied:1:0", "observer-html:satisfied:1:0"]);
	const first = firstRequestOf(result, 0);
	assert.ok(first.bodyBytes! < 23_000, `${first.bodyBytes} B`);
	const journal = journalOf(result);
	const decisions = journal.filter((event) => event.type === "context_admin_decision").map((event) => event.data);
	assert.deepEqual(decisions.map((decision) => [decision.operation, decision.action]), [["localized_edit", "continue_session"], ["construction", "reduce_context"]]);
	assert.ok(Math.abs(first.bodyBytes! - decisions[0]!.retainedRequestBytes) < 100, `${first.bodyBytes} B, expected ${decisions[0]!.retainedRequestBytes} B`);
	assert.ok(decisions[1]!.retainedRequestBytes < 40_000 && decisions[1]!.retainedRequestBytes + decisions[1]!.unreadContextBytes > 41_000);
	// Nothing was read, and no request was paused.
	assert.deepEqual(result.containers.flatMap((turn) => turn.toolEvents.map((event) => event.toolName)), ["edit", "write"]);
	assert.equal(result.preventivePause!.pauses.length, 0);
	const prompts = sessionFiles(result).map((file) => readFileSync(join(result.missionDir!, "pi-session", file), "utf8"));
	assert.doesNotMatch(prompts[0]!, /required file missing|Work unit 4 of 7 \(responsibility/);
	assert.match(prompts[1]!, /observer-html\.ts does not exist yet\. Create it and do not read it/);
	// The construction of the next unit keeps the approved visual specification.
	assert.match(prompts[1]!, /PODA_OBSERVER_VISUAL_SPECIFICATION/);
});

test("a repair that does not finish keeps its defects open and the mission failed", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await observerProject(0, OBSERVER_UNIT_FILES.applyEvent[MODEL], STEP_03_RENDERER);
	const typesOnly = call("edit", { path: RENDER, edits: [STEP_03_REPAIR[0]!] });
	const result = await runStep(2, "observer-render", [typesOnly, done, done]);
	assert.equal(result.status, "failed");
	const defects = result.causalRecoveryLedger!.errors.filter((error) => error.kind === "work_unit_defect");
	assert.ok(defects.length > 0 && defects.every((error) => error.status === "pending"), JSON.stringify(defects));
	const terminal = result.causalRecoveryLedger!.terminalConditions.at(-1)!;
	assert.ok(defects.every((error) => terminal.contributingCauseErrorIds.includes(error.errorId)));
	assert.ok(result.workUnits!.at(-1)!.status === "unsatisfied");
});

/** What step 04 measured: one new token for every 3.5 bytes of a first request. */
const answer = (name: string, args: Record<string, unknown>, input: number, output: number, cached = 0): PodaBrokerScriptStep =>
	({ ...call(name, args), usage: { input, cached, output } }) as PodaBrokerScriptStep;
const htmlEdit = (edits: readonly { readonly oldText: string; readonly newText: string }[]) => answer("edit", { path: HTML, edits }, 7_400, 1_100);
const promptOf = (result: PodaV01MissionResult, session: number) =>
	readFileSync(join(result.missionDir!, "pi-session", sessionFiles(result)[session]!), "utf8");
const padded = () => observerProject(STEP_04.model.length, OBSERVER_UNIT_FILES.applyEvent[MODEL], STEP_04.renderer, STEP_04_HTML);

test("the trajectory of observer step 04 is repeated, and its last session is paused and repaired instead of rejected", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await observerProject(STEP_04.model.length, OBSERVER_UNIT_FILES.applyEvent[MODEL], STEP_03_RENDERER);
	// Without the read of package.json, whose result the real mission never sent: its next request was the paused one.
	const requests = [...STEP_04.requests.slice(0, 5), ...STEP_04.requests.slice(6)];
	const result = await runStep(2, "observer-html", [...step04Script(1, 5), ...step04Script(7), htmlEdit([STEP_04_HTML_PANEL, ...STEP_04_HTML_REPAIR]), done]);

	// The same calls, with the same results, in the same sessions as in the real mission.
	const recorded = requests.map((request) => request.toolCalls.map((entry) => [entry.name, entry.isError]));
	assert.deepEqual(result.containers.slice(0, 3).map((turn) => turn.toolEvents.map((event) => [event.toolName, event.isError])), [recorded.slice(0, 5).flat(), recorded[5], recorded[6]]);
	const pauses = result.preventivePause!.pauses.map((pause) => pause.request.bodyBytes!);
	assert.equal(pauses.length, 3, JSON.stringify(result.reasons));
	for (const [index, bytes] of [...STEP_04.pausedBodyBytes, STEP_04.rejectedBodyBytes].entries()) assert.ok(Math.abs(pauses[index]! - bytes) < 3_000, `${pauses[index]} B, recorded ${bytes} B`);

	// The throwaway script stayed in the container: it is neither in the workspace nor in the checkpoint.
	assert.ok(result.containers[0]!.toolEvents.some((event) => event.toolName === "write" && event.path === "<external-path>"));
	assert.equal(existsSync(join(result.missionDir!, "workspace", "check-render.ts")), false);

	// Request 11 of the real mission was rejected although a session like the one that sent it still fitted.
	// Now it pauses. Only the closing message, sent after the last criterion was met, may find no budget.
	assert.equal(outcomes(result).slice(0, -1).includes("budget_rejection"), false);
	assert.equal(result.status, "completed", result.reasons.join("; "));
	assert.deepEqual(units(result).slice(3), ["observer-render:satisfied:1:1", "observer-html:satisfied:3:2"]);

	// What the third session is told before it decides to read.
	const prompt = promptOf(result, 2);
	assert.match(prompt, /Not created yet, so do not read them: test\/poda-observer\.test\.ts\./);
	assert.match(prompt, /observer-model\.ts: export function escapeObserverHtml\(value: string\): string/);
	const note = prompt.slice(prompt.indexOf("Workspace, as the controller sees it now"));
	assert.ok(note.indexOf("do not write scripts to try your work") > 0 && note.indexOf("do not write scripts to try your work") < PODA_WORKSPACE_NOTE_BYTES - 60);
	const [, model] = /src\/poda\/observer\/observer-model\.ts (\d+)/.exec(prompt)!;
	const [, room] = /can read about (\d+) more bytes/.exec(prompt)!;
	assert.ok(Number(model) > 12_800 && Number(room) < 6_000, `model ${model} B, room ${room} B`);
	for (const id of ["sessions", "pellizco"]) assert.match(prompt, new RegExp(`for the cards [a-z ]*${id}`));
});

test("a repair of the step 04 HTML survives useless reads, a partial edit, a refused edit, a cut answer and an answer without work", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const refused = { oldText: `\t${STEP_04_HTML_REPAIR[2]!.oldText}`, newText: "" };
	const variants: readonly (readonly [string, readonly PodaBrokerScriptStep[], string])[] = [
		// The reads of turn 3 again, then only the side panel, then the rest. With the view type in the context one more session starts, and it pauses before any paid request.
		["reads and partial edit", [...step04Script(8), htmlEdit([STEP_04_HTML_PANEL]), done, htmlEdit(STEP_04_HTML_REPAIR), done], "observer-html:satisfied:3:1"],
		["refused edit", [htmlEdit([STEP_04_HTML_PANEL, refused]), htmlEdit([STEP_04_HTML_PANEL, ...STEP_04_HTML_REPAIR]), done], "observer-html:satisfied:1:0"],
		["answer without work", [done, htmlEdit([STEP_04_HTML_PANEL, ...STEP_04_HTML_REPAIR]), done], "observer-html:satisfied:2:0"],
		// The answer is cut at the output limit before it calls any tool.
		["cut answer", [{ type: "message", text: "I will rewrite the page.", finishReason: "length", usage: { input: 7_400, cached: 0, output: 8_192 } }, htmlEdit([STEP_04_HTML_PANEL, ...STEP_04_HTML_REPAIR]), done], "observer-html:satisfied:2:0"],
	];
	for (const [name, script, expected] of variants) {
		const { runStep } = await padded();
		const result = await runStep(2, "observer-html", script);
		assert.equal(result.status, "completed", `${name}: ${result.reasons.join("; ")}`);
		assert.equal(units(result)[4], expected, name);
		assert.ok(result.ledger.usage.newTokens < 40_000, `${name}: ${result.ledger.usage.newTokens}`);
	}
});

test("a repair that never edits stops early and keeps most of its budget", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await padded();
	const result = await runStep(2, "observer-html", [done, done, done, done]);
	assert.equal(result.status, "failed");
	assert.equal(result.workUnits![4]!.status, "unsatisfied");
	assert.ok(result.workUnits![4]!.dispatches <= 2, `${result.workUnits![4]!.dispatches}`);
	assert.ok(result.ledger.usage.newTokens < 6_000, `${result.ledger.usage.newTokens}`);
	assert.equal(readFileSync(join(result.missionDir!, "workspace", HTML), "utf8"), STEP_04_HTML);
});

test("from the real files of step 04 two missions repair the model and the HTML and pass the protected acceptance", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await observerProject(STEP_04.model.length, STEP_04.model, STEP_04.renderer, STEP_04_HTML);
	const repaired = await runStep(1, "observer-html", [
		// The first repair forgets the cards after an event; the check of the next unit asks for them.
		answer("edit", { path: MODEL, edits: STEP_04_MODEL_BUILD_REPAIR }, 9_300, 2_000),
		done,
		answer("edit", { path: MODEL, edits: [STEP_04_MODEL_EVENT_REPAIR] }, 3_000, 300, 1_000),
		done,
		htmlEdit([STEP_04_HTML_PANEL, ...STEP_04_HTML_REPAIR]),
		done,
	]);
	assert.equal(repaired.status, "completed", repaired.reasons.join("; "));
	assert.deepEqual(units(repaired), [
		"observer-helpers:satisfied:0:0",
		"observer-build-view:satisfied:1:0",
		"observer-apply-event:satisfied:1:0",
		"observer-render:satisfied:0:0",
		"observer-html:satisfied:1:0",
	]);
	const first = journalOf(repaired).find((event) => event.type === "context_admin_decision")!.data;
	assert.equal(first.operation, "localized_edit");
	assert.ok(first.freshRequestBytes < 38_000, `${first.freshRequestBytes} B`);
	// What is left of the project, even if this mission had spent its whole budget.
	const closing = await runStep(2, "observer-tests", [write("index"), done, write("tests"), done], 37_350);
	assert.equal(closing.status, "completed", closing.reasons.join("; "));
	assert.equal(closing.pellizco!.status, "independent_verdict_pass");
	assert.deepEqual(closing.verification!.staging?.stages.map((stage) => stage.name), ["build", "test", "acceptance"]);
});

/** What step 05 left: the model repaired by the mission, the renderer and the HTML with six criteria to meet. */
const afterStep05 = () => observerProject(STEP_05.model.length, STEP_05.model, STEP_04.renderer, STEP_04_HTML);
/** What the project has left after step 05, and the limit of the mission that only repairs the HTML. */
const LEFT_NEW_TOKENS = 60_277;
const HTML_MISSION_NEW_TOKENS = 50_000;
/** A first request of the HTML repair cost 7,431 new tokens, and a request after it about 700 when the provider had it cached. */
const COLD = 7_431;
const correction = (edits: Parameters<typeof htmlEdit>[0], input = 8_900, cached = 8_192) => answer("edit", { path: HTML, edits }, input, 450, cached);

test("the calls of observer step 05 leave no budget for the HTML repair when it comes after the model", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await observerProject(STEP_04.model.length, STEP_04.model, STEP_04.renderer, STEP_04_HTML);
	// The prompts are the current ones. The real session also paused for 264 tokens before its edit, so the edit was refused one session later.
	const result = await runStep(1, "observer-html", [...step05Script(), correction(STEP_05_HTML_JOINED)]);
	assert.equal(result.status, "failed");
	assert.deepEqual(units(result).slice(1), ["observer-build-view:satisfied:1:1", "observer-apply-event:satisfied:0:0", "observer-render:satisfied:0:0", "observer-html:unsatisfied:1:0"]);
	assert.equal(outcomes(result).at(-1), "budget_rejection");
	const { bodyBytes } = result.preventivePause!.pauses[0]!.request;
	assert.ok(Math.abs(bodyBytes! - STEP_05.pausedBodyBytes[0]!) < 2_000, `${bodyBytes} B`);
	assert.equal(result.ledger.usage.newTokens, 37_073);
});

test("alone in its mission, the HTML repair survives the refused edit of step 05 and leaves room to close", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { runStep } = await afterStep05();
	const repaired = await runStep(1, "observer-html", [...step05Script(6), correction(STEP_05_HTML_JOINED), done, correction(STEP_05_HTML_AGENTS, 9_500, 0), done], HTML_MISSION_NEW_TOKENS);
	assert.equal(repaired.status, "completed", repaired.reasons.join("; "));
	assert.deepEqual(units(repaired).map((unit) => unit.split(":").slice(0, 2).join(":")), ["helpers", "build-view", "apply-event", "render", "html"].map((unit) => `observer-${unit}:satisfied`));
	// Only the closing message, sent after the last criterion was met, may find no budget.
	assert.equal(outcomes(repaired).slice(0, -1).includes("budget_rejection"), false);
	const left = LEFT_NEW_TOKENS - repaired.ledger.usage.newTokens;
	assert.ok(left > 37_350, `${left} new tokens left`);

	const closing = await runStep(2, "observer-tests", [write("index"), done, write("tests"), done], left);
	assert.equal(closing.status, "completed", closing.reasons.join("; "));
	assert.equal(closing.pellizco!.status, "independent_verdict_pass");
	assert.deepEqual(closing.verification!.staging?.stages.map((stage) => stage.name), ["build", "test", "acceptance"]);
});

/** The closing mission as a real model works: it reads the contract, and `failing` writes a test that fails and corrects it. */
const closingScript = (failing: boolean): PodaBrokerScriptStep[] => {
	const [path, tests] = Object.entries(OBSERVER_UNIT_FILES.tests)[0]!;
	const right = "/API-equivalent 0/";
	const wrong = "/API-equivalent 1/";
	const reads = [[CONTRACT, 31, 218], ["src/poda/poda-event-journal.ts", 44, 7]] as const;
	return [
		answer("write", { path: INDEX, content: OBSERVER_UNIT_FILES.index[INDEX]! }, 1_600, 200),
		done,
		{
			type: "tool_calls",
			toolCalls: reads.map(([file, offset, limit]) => ({ id: `call_${(calls += 1)}`, name: "read", arguments: { path: file, offset, limit } })),
			usage: { input: 2_400, cached: 0, output: 160 },
		},
		answer("write", { path, content: `${failing ? tests.replace(right, wrong) : tests}// ${"x".repeat(2_400)}\n` }, 7_200, 1_900),
		done,
		...(failing ? [answer("edit", { path, edits: [{ oldText: wrong, newText: right }] }, 9_000, 120), done] : []),
	];
};

test("the closing mission pays its reads, a failing test and lost cache with what the HTML repair leaves", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const html = [...STEP_05_HTML_JOINED, ...STEP_05_HTML_AGENTS].reduce((text, change) => text.replace(change.oldText, () => change.newText), STEP_04_HTML);
	const { runStep } = await observerProject(STEP_05.model.length, STEP_05.model, STEP_04.renderer, html);
	const closing = await runStep(1, "observer-tests", closingScript(true), 37_350);
	assert.equal(closing.status, "completed", closing.reasons.join("; "));
	assert.equal(closing.pellizco!.status, "independent_verdict_pass");
	// The session that corrects the file is told which test failed and why, and holds the file.
	const prompt = promptOf(closing, 1);
	assert.match(prompt, /its tests do not pass: [^\n]{0,10}a known zero stays zero: The input did not match the regular expression \/API-equivalent 1\//);
	assert.match(prompt, /--- test\/poda-observer\.test\.ts lines 1-/);
});

test("the HTML repair alone survives lost cache, useless reads, a partial edit, a cut answer and a refused call", async (t) => {
	if (await dockerMissing()) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const [spans, totals, agents, panel] = STEP_05_HTML_JOINED;
	const overlap = STEP_05.requests[5]!.toolCalls[0]!.arguments.edits as Parameters<typeof htmlEdit>[0];
	const separate = (groups: readonly (readonly { readonly oldText: string; readonly newText: string }[])[]): PodaBrokerScriptStep => ({
		type: "tool_calls",
		toolCalls: groups.map((edits) => ({ id: `call_${(calls += 1)}`, name: "edit", arguments: { path: HTML, edits } })),
		usage: { input: COLD, cached: 0, output: 1_500 },
	});
	const lost = (edits: Parameters<typeof htmlEdit>[0]) => answer("edit", { path: HTML, edits }, 8_900, 1_400);
	const variants: readonly (readonly [string, readonly PodaBrokerScriptStep[]])[] = [
		["separate calls, one refused", [separate([[spans!], [overlap[2]!, overlap[3]!], [totals!], [panel!]]), correction([agents!]), correction(STEP_05_HTML_AGENTS), done]],
		["refused and no cache at all", [...step05Script(6), lost(STEP_05_HTML_JOINED), lost(STEP_05_HTML_AGENTS), done]],
		["the reads of step 05", [...step05Script(4), correction(STEP_05_HTML_JOINED), correction(STEP_05_HTML_AGENTS), done]],
		["one group at a time", [correction([spans!, totals!], COLD, 0), correction([panel!]), correction([agents!]), correction(STEP_05_HTML_AGENTS), done]],
		["cut answer", [{ type: "message", text: "I will rewrite the page.", finishReason: "length", usage: { input: COLD, cached: 0, output: 8_192 } }, lost(STEP_05_HTML_JOINED), correction(STEP_05_HTML_AGENTS), done]],
	];
	for (const [name, script] of variants) {
		const { runStep } = await afterStep05();
		const result = await runStep(1, "observer-html", script, HTML_MISSION_NEW_TOKENS);
		const spent = result.ledger.usage.newTokens;
		// A cut answer and then no cache cost too much to finish, but what was written stays and the project keeps more than half.
		const expected = name === "cut answer" ? "failed" : "completed";
		assert.equal(result.status, expected, `${name}: ${result.reasons.join("; ")}`);
		assert.ok(spent < LEFT_NEW_TOKENS / 2, `${name}: ${spent}`);
		assert.notEqual(readFileSync(join(result.missionDir!, "workspace", HTML), "utf8"), STEP_04_HTML, name);
		// The call that quotes one line twice is refused, and the other three of the same answer stay.
		if (name === "separate calls, one refused") assert.deepEqual(result.containers[0]!.toolEvents.slice(0, 4).map((event) => event.isError), [false, true, false, false]);
		if (name !== "refused and no cache at all") continue;
		// The most expensive repair that completes: the closing mission still fits if it makes no mistake.
		const closing = await runStep(2, "observer-tests", closingScript(false), LEFT_NEW_TOKENS - spent);
		assert.equal(closing.status, "completed", closing.reasons.join("; "));
		assert.equal(closing.pellizco!.status, "independent_verdict_pass");
	}
});
