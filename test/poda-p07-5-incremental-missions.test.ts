import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closePodaProjectMission,
	createPodaProjectLedger,
	evaluatePodaProjectCapacity,
	evaluatePodaProjectAdmission,
	openPodaProjectMission,
	podaReplanFor,
	planPodaIncrementalMissions,
	readPodaProjectLedger,
	restorePodaProjectCheckpoint,
	savePodaProjectCheckpoint,
	summarizePodaProjectLedger,
	type PodaProjectLedgerEntry,
	type PodaProjectLink,
	type PodaProjectUsage,
} from "../src/poda/p07-5-incremental-missions.js";
import { runDocker } from "../src/lab.js";
import { OBSERVER_UNIT_FILES } from "./fixtures/poda-observer-units.js";
import { podaDockerProbe } from "./poda-docker-probe.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

const pilotPiPackageDir = (() => {
	try {
		return resolvePilotsPiPackageDir();
	} catch {
		return "<PI_PACKAGE_DIR>";
	}
})();

const AT = "2026-12-16T00:00:00.000Z";
const usage = (newTokens: number): PodaProjectUsage => ({
	grossTokens: newTokens * 3,
	newTokens,
	turns: 1,
	generativeProcesses: 1,
	preventivePauses: 1,
	verifications: 1,
	contextReconstructionTokens: 100,
});
const budget = { maxGrossTokens: 30_000, maxNewTokens: 10_000 };

function project(): { path: string; link: (change?: Partial<PodaProjectLink>) => PodaProjectLink } {
	const path = join(mkdtempSync(join(tmpdir(), "poda-project-")), "ledger.jsonl");
	createPodaProjectLedger({
		path,
		projectId: "observer",
		at: AT,
		history: [
			{ missionId: "r5", authorizationReference: "auth-r5", status: "failed", usage: usage(5_000), source: "test" },
			{ missionId: "r6", authorizationReference: "auth-r6", status: "failed", usage: usage(7_000), source: "test" },
		],
	});
	return {
		path,
		link: (change = {}) => ({
			projectId: "observer",
			ledgerPath: path,
			expectedHeadSha256: summarizePodaProjectLedger(readPodaProjectLedger(path, "observer")).headSha256,
			caps: { maxGrossTokens: 100_000, maxNewTokens: 30_000 },
			...change,
		}),
	};
}

/** Fields of a result from which the runtime counts what a mission used. */
const resultOf = (spent: PodaProjectUsage) => ({
	ledger: { usage: { grossTokens: spent.grossTokens, newTokens: spent.newTokens, turnsStarted: spent.turns, generativeProcesses: spent.generativeProcesses } },
	turns: [{ nativeSessionId: "s1" }, { nativeSessionId: "s2", requestTelemetry: [{ usage: { input: spent.contextReconstructionTokens } }] }],
	preventivePause: { pauses: Array.from({ length: spent.preventivePauses }, () => ({})) },
	workUnitCheckRuns: spent.verifications,
});

/** What a mission leaves on the disk: its result, or only its journal after a crash, and its checkpoint. */
function evidenceOf(opened: PodaProjectLedgerEntry, status: string | null, spent = usage(1000), change: Record<string, unknown> = {}) {
	assert.ok(opened.kind === "opened");
	const root = mkdtempSync(join(tmpdir(), "poda-evidence-"));
	const { missionId, authorizationReference } = opened;
	const path = join(root, status ? "mission-result.json" : "journal.jsonl");
	const event = (type: string, data: object) => JSON.stringify({ schemaVersion: 1, at: AT, missionId, type, data });
	writeFileSync(
		path,
		status
			? JSON.stringify({ missionId, status, reasons: ["unit x is not satisfied"], authorization: { authorizationReference }, ...resultOf(spent), ...change })
			: `${event("mission_started", { authorizationReference, ...change })}\n${event("turn_started", { turn: 1 })}\n`,
	);
	mkdirSync(join(root, "workspace"));
	writeFileSync(join(root, "workspace/a.ts"), "export const a = 1;\n");
	const checkpoint = (source: object = {}) => {
		const outputDir = mkdtempSync(join(tmpdir(), "poda-own-checkpoint-"));
		const saved = savePodaProjectCheckpoint({
			workspacePath: join(root, "workspace"),
			paths: ["a.ts"],
			outputDir,
			checkpointId: "own",
			createdAt: AT,
			source: {
				missionId,
				authorizationReference,
				evidence: `mission-result.json sha256 ${createHash("sha256").update(readFileSync(path)).digest("hex")}`,
				note: "not approved",
				...source,
			},
		});
		return { checkpointPath: join(outputDir, "checkpoint.json"), checkpointManifestSha256: saved.manifestSha256 };
	};
	return { path, checkpoint };
}
const diagnosis = { cause: "the unit reads too many files", change: "one unit, with the files already listed" };

test("the plan groups two pending units by default, leaves out finished ones and accepts another grouping", () => {
	const units = ["a", "b", "c", "d", "e"].map((workUnitId) => ({ workUnitId, satisfied: workUnitId === "a" }));
	const plan = planPodaIncrementalMissions({ units });
	assert.deepEqual(plan.alreadySatisfied, ["a"]);
	assert.deepEqual(plan.missions, [
		{ sequence: 1, workUnitIds: ["b", "c"], throughWorkUnitId: "c", closing: false },
		{ sequence: 2, workUnitIds: ["d", "e"], throughWorkUnitId: "e", closing: true },
	]);
	const grouped = planPodaIncrementalMissions({ units, groups: [["b"], ["c", "d", "e"]] });
	assert.deepEqual(grouped.missions.map((mission) => mission.workUnitIds), [["b"], ["c", "d", "e"]]);
	assert.throws(() => planPodaIncrementalMissions({ units, groups: [["b", "c"], ["e"]] }), /every pending unit once and in order/);
	assert.throws(() => planPodaIncrementalMissions({ units, unitsPerMission: 0 }), /positive integer/);
	assert.deepEqual(planPodaIncrementalMissions({ units: [units[0]!] }).missions, []);
});

test("the project keeps adding failed missions, and one that never closed counts with its whole budget", () => {
	const { path, link } = project();
	let next: Partial<PodaProjectLink> = {};
	const admission = (change: Partial<PodaProjectLink> = {}, authorizationReference = "auth-1") =>
		evaluatePodaProjectAdmission({ link: link({ ...next, ...change }), missionId: "m2", authorizationReference, budget });
	assert.deepEqual(admission(), []);

	const first = link();
	const opened = openPodaProjectMission({ link: first, missionId: "m1", authorizationReference: "auth-1", budget, at: AT });
	const open = summarizePodaProjectLedger(readPodaProjectLedger(path, "observer"));
	assert.equal(open.spent.newTokens, 12_000);
	assert.equal(open.committed.newTokens, 22_000);
	assert.deepEqual(open.unclosedMissions, ["m1"]);

	closePodaProjectMission({ link: first, opened, status: "failed", usage: usage(9_000), at: AT });
	const closed = summarizePodaProjectLedger(readPodaProjectLedger(path, "observer"));
	assert.deepEqual(closed.spent, { ...usage(21_000), turns: 3, generativeProcesses: 3, preventivePauses: 3, verifications: 3, contextReconstructionTokens: 300 });
	assert.deepEqual(closed.unclosedMissions, []);
	assert.equal(closed.missions, 3);

	const roomy = { caps: { maxGrossTokens: 100_000, maxNewTokens: 31_000 }, capsRaiseAuthorizationReference: "raise-1" };
	assert.match(admission(roomy, "auth-2").join(), /ended as failed: recalculate the plan.*prepare the next one from its own checkpoint/);
	const evidence = evidenceOf(opened, "failed", usage(9_000));
	const own = evidence.checkpoint();
	const replan = podaReplanFor({ entries: readPodaProjectLedger(path, "observer"), evidencePath: evidence.path, ...own, missionId: "m2", budget, diagnosis });
	assert.match(admission({ ...roomy, replan }, "auth-2").join(), /its own checkpoint/);
	next = { replan, checkpointManifestSha256: own.checkpointManifestSha256 };
	assert.deepEqual(admission(roomy, "auth-2"), []);

	// 21 000 spent + 10 000 planned does not fit in 30 000, however the mission ended.
	assert.match(admission({}, "auth-2").join(), /project cap for new tokens exceeded: 21000 already counted \+ 10000/);
	assert.match(admission({ caps: { maxGrossTokens: 100_000, maxNewTokens: 90_000 } }, "auth-2").join(), /raised from 30000 to 90000 without its own authorization/);
	assert.deepEqual(
		admission({ caps: { maxGrossTokens: 100_000, maxNewTokens: 90_000 }, capsRaiseAuthorizationReference: "raise-1" }, "auth-2"),
		[],
	);
	// The raise needs a reference of its own: not the one of this mission, nor one already used.
	for (const reused of ["auth-2", "auth-1"]) {
		assert.match(
			admission({ caps: { maxGrossTokens: 100_000, maxNewTokens: 90_000 }, capsRaiseAuthorizationReference: reused }, "auth-2").join(),
			/without its own authorization/,
		);
	}
	assert.match(
		admission({ caps: { maxGrossTokens: 100_000, maxNewTokens: 90_000 }, capsRaiseAuthorizationReference: "auth-2" }, " auth-2 ").join(),
		/without its own authorization/,
	);
});

test("a used authorization, an outdated ledger head and an edited ledger are refused", () => {
	const { path, link } = project();
	const prepared = link();
	for (const used of ["auth-r6", " auth-r6 "]) {
		assert.match(evaluatePodaProjectAdmission({ link: prepared, missionId: "m1", authorizationReference: used, budget }).join(), /already used/);
	}
	openPodaProjectMission({ link: prepared, missionId: "m1", authorizationReference: "auth-1", budget, at: AT });
	assert.throws(
		() => openPodaProjectMission({ link: prepared, missionId: "m2", authorizationReference: "auth-2", budget, at: AT }),
		/changed after this mission was prepared/,
	);

	const text = readFileSync(path, "utf8");
	writeFileSync(path, text.replace('"newTokens":7000', '"newTokens":70'));
	assert.throws(() => readPodaProjectLedger(path, "observer"), /entry 2 does not continue the chain/);
	assert.match(evaluatePodaProjectAdmission({ link: prepared, missionId: "m1", authorizationReference: "auth-3", budget }).join(), /does not continue/);
	writeFileSync(path, text.split("\n").slice(1).join("\n"));
	assert.throws(() => readPodaProjectLedger(path, "observer"), /entry 1 does not continue/);
	assert.throws(
		() => createPodaProjectLedger({ path, projectId: "observer", at: AT, history: [{ missionId: "x", authorizationReference: "x", status: "failed", usage: usage(1), source: "x" }] }),
		/already exists/,
	);
});

test("a checkpoint carries several files as untrusted work and refuses changed, extra or unauthorized ones", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-project-checkpoint-"));
	const workspace = join(root, "from");
	const paths = ["src/poda/observer/observer-model.ts", "src/poda/observer/observer-render.ts"];
	mkdirSync(join(workspace, "src/poda/observer"), { recursive: true });
	for (const path of paths) writeFileSync(join(workspace, path), `export const from = "${path}";\n`);
	const save = (outputDir: string, files = paths) =>
		savePodaProjectCheckpoint({
			workspacePath: workspace,
			paths: files,
			outputDir,
			checkpointId: "c1",
			source: { missionId: "m1", authorizationReference: "auth-1", evidence: "test", note: "not approved" },
			createdAt: AT,
		});
	const { checkpoint, manifestSha256 } = save(join(root, "c1"));
	assert.deepEqual([checkpoint.untrusted, checkpoint.status, checkpoint.appliedToRepository], [true, "unapproved_candidate_checkpoint", false]);

	const restore = (change: object = {}) =>
		restorePodaProjectCheckpoint({
			checkpointDir: join(root, "c1"),
			expectedManifestSha256: manifestSha256,
			workspacePath: join(root, "to"),
			authorizedPaths: ["src/poda/observer/**"],
			...change,
		});
	assert.equal(restore().files.length, 2);
	assert.equal(readFileSync(join(root, "to", paths[1]!), "utf8"), readFileSync(join(workspace, paths[1]!), "utf8"));
	assert.throws(() => restore({ authorizedPaths: [paths[0]!] }), /outside the authorized paths/);
	assert.throws(() => restore({ expectedManifestSha256: "0".repeat(64) }), /manifest hash/);
	writeFileSync(join(root, "c1/files/extra.ts"), "");
	assert.throws(() => restore(), /do not match its manifest/);

	assert.throws(() => save(join(root, "c2"), ["../outside.ts"]), /plain relative path/);
	save(join(root, "c3"));
	writeFileSync(join(root, "c3/files", paths[0]!), "changed");
	assert.throws(() => restore({ checkpointDir: join(root, "c3") }), /file hash does not match/);
});

test("the preparation script plans only the pending units, starts from the real spending and leaves the mission inactive", async (t) => {
	if ((await podaDockerProbe()).code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const root = mkdtempSync(join(tmpdir(), "poda-prepare-step-"));
	const script = (...args: string[]) =>
		spawnSync(process.execPath, [join(process.cwd(), "scripts/poda-p07-5/prepare-observer-step.mjs"), ...args], { encoding: "utf8" });
	const ledger = join(root, "ledger.jsonl");
	const started = JSON.parse(script("init-ledger", "--ledger", ledger).stdout) as { spent: PodaProjectUsage; missions: number };
	assert.deepEqual([started.missions, started.spent.grossTokens, started.spent.newTokens], [4, 304_040, 103_592]);

	const missionDir = join(root, "mission");
	const model = "src/poda/observer/observer-model.ts";
	mkdirSync(join(missionDir, "workspace/src/poda/observer"), { recursive: true });
	writeFileSync(join(missionDir, "workspace", model), OBSERVER_UNIT_FILES.helpers[model]!);
	writeFileSync(
		join(missionDir, "mission-result.json"),
		JSON.stringify({ missionId: "m", status: "failed", authorization: { authorizationReference: "auth-m" } }),
	);
	const saved = JSON.parse(script("checkpoint", "--mission-dir", missionDir, "--output", join(root, "checkpoint")).stdout) as {
		manifestSha256: string;
	};
	const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const prepare = (output: string, capNew: string, authorize = "STEP-1") =>
		script(
			"prepare", "--approved-revision", revision, "--checkpoint", join(root, "checkpoint"),
			"--checkpoint-sha256", saved.manifestSha256, "--ledger", ledger, "--cap-gross", "1000000", "--cap-new", capNew,
			"--operator", "operator-test", "--authorize", authorize, "--output", join(root, output),
			"--pi-package", pilotPiPackageDir,
		);
	const ledgerBefore = readFileSync(ledger, "utf8");
	const ran = prepare("step-1", "300000");
	assert.equal(ran.status, 0, ran.stderr);
	const plan = JSON.parse(ran.stdout) as {
		status: string;
		alreadySatisfied: string[];
		missions: { workUnitIds: string[] }[];
		missionFile: string;
		capacity: { coversPlan: boolean; remaining: { newTokens: number } };
		preventivePause: { profileId: string; authorizedMaxBodyBytes: number; watermarks: Record<string, number> };
	};
	assert.deepEqual([plan.capacity.coversPlan, plan.capacity.remaining.newTokens], [true, 300_000 - 103_592]);
	assert.equal(plan.preventivePause.profileId, "poda-observer/v2");
	assert.deepEqual(Object.keys(plan.preventivePause.watermarks), ["observer-build-view", "observer-apply-event"]);
	assert.ok(Object.values(plan.preventivePause.watermarks).every((bytes) => bytes >= 32_768 && bytes <= plan.preventivePause.authorizedMaxBodyBytes));
	assert.equal(plan.status, "prepared_inactive_requires_operator_authorization");
	assert.deepEqual(plan.alreadySatisfied, ["observer-helpers"]);
	assert.deepEqual(plan.missions.map((mission) => mission.workUnitIds), [
		["observer-build-view", "observer-apply-event"],
		["observer-render", "observer-html"],
		["observer-index", "observer-tests"],
	]);
	const spec = JSON.parse(readFileSync(plan.missionFile, "utf8")) as {
		upstream: { activation: unknown };
		missionContract: { acceptanceCriteria: string[] };
		project: PodaProjectLink;
	};
	assert.equal(spec.upstream.activation, null);
	assert.match(spec.missionContract.acceptanceCriteria[0]!, /^Partial step, not acceptance of the observer/);
	assert.equal(spec.project.checkpointManifestSha256, saved.manifestSha256);
	assert.equal(readFileSync(ledger, "utf8"), ledgerBefore);

	const overCap = prepare("step-2", "150000");
	assert.equal(overCap.status, 1);
	assert.match(overCap.stderr, /project cap for new tokens exceeded: 103592 already counted \+ 60000/);
	assert.match(prepare("step-3", "300000", "PODA-SELFDEV-OBSERVER-006").stderr, /already used/);
	assert.equal(existsSync(join(root, "step-2/mission.json")), false);

	// That mission runs and fails: the next one needs its folder, its checkpoint, a cause and a change.
	const mission = JSON.parse(readFileSync(plan.missionFile, "utf8")) as { missionContract: { missionId: string; budget: typeof budget } };
	const { missionId, budget: stepBudget } = mission.missionContract;
	const opened = openPodaProjectMission({ link: spec.project, missionId, authorizationReference: "STEP-1", budget: stepBudget, at: AT });
	closePodaProjectMission({ link: spec.project, opened, status: "failed", usage: usage(2_000), at: AT });
	writeFileSync(
		join(missionDir, "mission-result.json"),
		JSON.stringify({ missionId, status: "failed", reasons: ["unit not satisfied"], authorization: { authorizationReference: "STEP-1" }, ...resultOf(usage(2_000)) }),
	);
	const own = JSON.parse(script("checkpoint", "--mission-dir", missionDir, "--output", join(root, "own")).stdout) as { manifestSha256: string };
	const again = (output: string, checkpoint: string, sha: string, ...extra: string[]) =>
		script(
			"prepare", "--approved-revision", revision, "--checkpoint", join(root, checkpoint), "--checkpoint-sha256", sha,
			"--ledger", ledger, "--cap-gross", "1000000", "--cap-new", "300000", "--operator", "operator-test", "--authorize", "STEP-2",
			"--output", join(root, output), "--failed-mission-dir", missionDir, ...extra,
			"--pi-package", pilotPiPackageDir,
		);
	assert.match(again("step-4", "own", own.manifestSha256, "--diagnosis", "too many reads").stderr, /--plan-change/);
	const reasons = ["--diagnosis", "too many reads", "--plan-change", "files listed first"];
	assert.match(again("step-5", "checkpoint", saved.manifestSha256, ...reasons).stderr, /does not come from the evidence/);
	const second = again("step-6", "own", own.manifestSha256, ...reasons);
	assert.equal(second.status, 0, second.stderr);
	// What the runtime will check is the mission that was written, not what the script had in memory.
	const written = JSON.parse(readFileSync(join(root, "step-6/mission.json"), "utf8")) as { missionContract: { missionId: string; budget: typeof budget }; project: PodaProjectLink };
	const admitted = { link: written.project, missionId: written.missionContract.missionId, authorizationReference: "STEP-2", budget: written.missionContract.budget };
	assert.deepEqual(evaluatePodaProjectAdmission(admitted), []);
});

test("after a completed mission the next one needs no new diagnosis, and after a crash it does", () => {
	const run = (status: string | null) => {
		const { link } = project();
		const first = link();
		const opened = openPodaProjectMission({ link: first, missionId: "m1", authorizationReference: "auth-1", budget: { maxGrossTokens: 3000, maxNewTokens: 1000 }, at: AT });
		if (status) closePodaProjectMission({ link: first, opened, status, usage: usage(1000), at: AT });
		const evaluate = (change: Partial<PodaProjectLink> = {}) =>
			evaluatePodaProjectAdmission({ link: link(change), missionId: "m2", authorizationReference: "auth-2", budget });
		const replan = () =>
			podaReplanFor({
				entries: readPodaProjectLedger(first.ledgerPath, "observer"),
				evidencePath: evidenceOf(opened, status).path,
				checkpointPath: null,
				checkpointManifestSha256: null,
				missionId: "m2",
				budget,
				diagnosis,
			});
		return { evaluate, replan };
	};
	assert.deepEqual(run("completed").evaluate(), []);
	const crashed = run(null);
	assert.match(crashed.evaluate().join(), /ended as unclosed: recalculate/);
	// It left no checkpoint of its own, so the previous one may be used again.
	assert.deepEqual(crashed.evaluate({ replan: crashed.replan() }), []);
	assert.match(run("cancelled").evaluate().join(), /ended as cancelled/);
});

test("a new plan is admitted only with the real evidence, checkpoint, diagnosis and plan of the failed mission", () => {
	const { path, link } = project();
	const roomy = { caps: { maxGrossTokens: 200_000, maxNewTokens: 60_000 } };
	const first = link(roomy);
	const opened = openPodaProjectMission({ link: first, missionId: "m1", authorizationReference: "auth-1", budget, at: AT });
	closePodaProjectMission({ link: first, opened, status: "failed", usage: usage(9_000), at: AT });
	const evidence = evidenceOf(opened, "failed", usage(9_000));
	const own = evidence.checkpoint();
	const entries = readPodaProjectLedger(path, "observer");
	const build = (change: Partial<Parameters<typeof podaReplanFor>[0]> = {}) =>
		podaReplanFor({ entries, evidencePath: evidence.path, ...own, missionId: "m2", budget, diagnosis, ...change });
	const admit = (change: Partial<PodaProjectLink> = {}, mission: object = {}) =>
		evaluatePodaProjectAdmission({
			link: link({ ...roomy, replan: build(), checkpointManifestSha256: own.checkpointManifestSha256, ...change }),
			missionId: "m2",
			authorizationReference: "auth-2",
			budget,
			...mission,
		}).join("; ");
	assert.equal(admit(), "");
	const replan = build();
	const withReplan = (change: object) => admit({ replan: { ...replan, ...change } });

	// Hash: well formed is not enough.
	assert.match(withReplan({ evidenceSha256: "a".repeat(64) }), /evidence .* does not have the hash/);
	assert.match(withReplan({ evidencePath: join(tmpdir(), "poda-nothing-here", "mission-result.json") }), /evidence .* cannot be read/);
	assert.match(withReplan({ afterMissionSha256: "0".repeat(64) }), /another mission of the ledger/);

	// Evidence that exists and has its right hash, but is of something else.
	for (const [change, reason] of [
		[{ missionId: "other" }, /is of mission other/],
		[{ status: "completed" }, /says completed and the ledger says failed/],
		[{ authorization: { authorizationReference: "auth-9" } }, /another authorization/],
		[resultOf(usage(10)), /another consumption/],
		[resultOf({ ...usage(9_000), turns: 9 }), /another consumption/],
		[resultOf({ ...usage(9_000), verifications: 9 }), /another consumption/],
		[{ ledger: null }, /does not have the expected fields/],
	] as const) {
		const other = evidenceOf(opened, "failed", usage(9_000), change);
		const otherSha = createHash("sha256").update(readFileSync(other.path)).digest("hex");
		assert.match(withReplan({ evidencePath: other.path, evidenceSha256: otherSha }), reason);
		assert.throws(() => build({ evidencePath: other.path }), reason);
	}

	// Checkpoint: the one of the link, saved from this mission and from this evidence.
	for (const source of [{ missionId: "other" }, { evidence: "another result" }, { authorizationReference: "auth-9" }]) {
		const foreign = evidence.checkpoint(source);
		assert.match(
			admit({ replan: { ...replan, checkpointPath: foreign.checkpointPath }, checkpointManifestSha256: foreign.checkpointManifestSha256 }),
			/checkpoint .* does not come from the evidence/,
		);
	}
	assert.match(admit({ checkpointManifestSha256: "b".repeat(64) }), /checkpoint .* is not the one of this mission/);
	assert.match(withReplan({ checkpointPath: null }), /checkpoint/);

	// Diagnosis: it repeats what the evidence says and adds a cause and a change.
	assert.match(withReplan({ diagnosis: { ...replan.diagnosis, observed: ["everything was fine"] } }), /diagnosis does not match the reasons/);
	assert.match(withReplan({ diagnosis: { ...replan.diagnosis, cause: " " } }), /diagnosis needs a cause and a change/);
	for (const broken of ["x", null, { ...replan.diagnosis, cause: 1 }, { ...replan.diagnosis, change: {} }]) {
		assert.match(withReplan({ diagnosis: broken }), /diagnosis/);
	}

	// Plan: the diagnosis was written for this mission and this budget.
	assert.match(admit({}, { missionId: "m3" }), /plan .* is not the one of this mission/);
	assert.match(admit({}, { budget: { ...budget, maxNewTokens: 9_000 } }), /plan .* is not the one of this mission/);
	assert.match(admit({}, { budget: { ...budget, maxTurns: 999 } }), /plan .* is not the one of this mission/);
	assert.equal(admit({}, { budget: Object.fromEntries(Object.entries(budget).reverse()) }), "");
	assert.match(withReplan({ diagnosis: { ...replan.diagnosis, cause: "something else" } }), /plan .* is not the one of this mission/);

	// The evidence changes after the preparation: opening the mission reads it again.
	const prepared = link({ ...roomy, replan, checkpointManifestSha256: own.checkpointManifestSha256 });
	writeFileSync(evidence.path, readFileSync(evidence.path, "utf8").replace("not satisfied", "satisfied"));
	assert.throws(
		() => openPodaProjectMission({ link: prepared, missionId: "m2", authorizationReference: "auth-2", budget, at: AT }),
		/does not have the hash/,
	);
});

test("after a crash the journal must be the one of the mission that never closed", () => {
	const { path, link } = project();
	const opened = openPodaProjectMission({ link: link(), missionId: "m1", authorizationReference: "auth-1", budget: { maxGrossTokens: 3000, maxNewTokens: 1000 }, at: AT });
	const entries = readPodaProjectLedger(path, "observer");
	const build = (evidencePath: string) =>
		podaReplanFor({ entries, evidencePath, checkpointPath: null, checkpointManifestSha256: null, missionId: "m2", budget, diagnosis });
	assert.deepEqual(build(evidenceOf(opened, null).path).diagnosis.observed, ["last event: turn_started"]);
	// The same mission id ran before with another authorization.
	assert.throws(() => build(evidenceOf(opened, null, usage(1), { authorizationReference: "auth-0" }).path), /another authorization/);
	const mixed = evidenceOf(opened, null).path;
	writeFileSync(mixed, readFileSync(mixed, "utf8").replace(/"m1"(?=,"type":"turn_started")/, '"m9"'));
	assert.throws(() => build(mixed), /is of mission m9/);
	const finished = evidenceOf(opened, null).path;
	writeFileSync(finished, `${readFileSync(finished, "utf8")}${JSON.stringify({ schemaVersion: 1, at: AT, missionId: "m1", type: "mission_finished", data: { status: "completed" } })}\n`);
	assert.throws(() => build(finished), /use its mission-result.json/);

	// It finished and its use was never confirmed: it stays open, and its result and checkpoint are needed.
	const left = evidenceOf(opened, "completed");
	const own = left.checkpoint();
	const next = { entries, evidencePath: left.path, missionId: "m2", budget, diagnosis };
	const admit = (replan: PodaProjectLink["replan"]) =>
		evaluatePodaProjectAdmission({
			link: link({ replan, checkpointManifestSha256: own.checkpointManifestSha256 }),
			missionId: "m2", authorizationReference: "auth-2", budget,
		}).join();
	const replan = podaReplanFor({ ...next, ...own });
	assert.deepEqual(replan.diagnosis.observed, ["status: completed", "unit x is not satisfied"]);
	assert.doesNotMatch(admit(replan), /recalculate/);
	assert.match(admit(podaReplanFor({ ...next, ...own, checkpointPath: null })), /checkpoint .* cannot be read/);
});

test("the operator scripts pass every option as one argument", () => {
	// PowerShell splits --output=(...) in two, and the file is never written.
	for (const name of ["run-observer-step.ps1", "compare-quota-panel.ps1"]) {
		assert.doesNotMatch(readFileSync(join("scripts/poda-p07-5", name), "utf8"), /\s--[a-z-]+=\(/, name);
	}
});

test("the capacity after a failed mission is reserved explicitly and no ceiling is raised by itself", () => {
	// The figures of the observer project after step 01.
	const caps = { maxGrossTokens: 904_040, maxNewTokens: 283_592 };
	const nextBudget = { maxGrossTokens: 200_000, maxNewTokens: 60_000 };
	const after = evaluatePodaProjectCapacity({ committed: { grossTokens: 319_553, newTokens: 116_289 }, caps, nextBudget, futureMissions: 2 });
	assert.deepEqual(after.remaining, { grossTokens: 584_487, newTokens: 167_303 });
	assert.deepEqual(after.remainingAfterNext, { grossTokens: 384_487, newTokens: 107_303 });
	assert.deepEqual([after.coversPlan, after.shortfall], [false, { grossTokens: 15_513, newTokens: 12_697 }]);
	assert.deepEqual(
		after.alternatives.map((entry) => [entry.id, entry.nextMission.newTokens, entry.perFutureMission.newTokens, entry.perFutureMission.grossTokens, entry.futureMissions, entry.needsNewCeilingAuthorization]),
		[
			["smaller_future_missions", 60_000, 53_651, 192_243, 2, false],
			["same_for_all", 55_767, 55_767, 194_829, 2, false],
			["one_future_mission_less", 60_000, 60_000, 200_000, 1, false],
			["raise_the_ceiling", 60_000, 60_000, 200_000, 2, true],
		],
	);
	// Every alternative without a new authorization fits under the ceiling of today.
	for (const entry of after.alternatives.filter((candidate) => !candidate.needsNewCeilingAuthorization)) {
		assert.ok(entry.nextMission.newTokens + entry.perFutureMission.newTokens * entry.futureMissions <= after.remaining.newTokens, entry.id);
		assert.ok(entry.nextMission.grossTokens + entry.perFutureMission.grossTokens * entry.futureMissions <= after.remaining.grossTokens, entry.id);
	}
	const before = evaluatePodaProjectCapacity({ committed: { grossTokens: 304_040, newTokens: 103_592 }, caps, nextBudget, futureMissions: 2 });
	assert.deepEqual([before.coversPlan, before.alternatives], [true, []]);
});
