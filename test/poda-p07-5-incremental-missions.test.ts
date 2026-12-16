import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closePodaProjectMission,
	createPodaProjectLedger,
	evaluatePodaProjectAdmission,
	openPodaProjectMission,
	planPodaIncrementalMissions,
	readPodaProjectLedger,
	restorePodaProjectCheckpoint,
	savePodaProjectCheckpoint,
	summarizePodaProjectLedger,
	type PodaProjectLink,
	type PodaProjectUsage,
} from "../src/poda/p07-5-incremental-missions.js";
import { runDocker } from "../src/lab.js";
import { OBSERVER_UNIT_FILES } from "./fixtures/poda-observer-units.js";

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
		evaluatePodaProjectAdmission({ link: link({ ...next, ...change }), authorizationReference, budget });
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
	const replan = { afterMissionSha256: opened.sha256, diagnosis: "the unit needs fewer reads", evidenceSha256: "a".repeat(64) };
	assert.match(admission({ ...roomy, replan }, "auth-2").join(), /its own checkpoint/);
	for (const wrong of [{ afterMissionSha256: "0".repeat(64) }, { diagnosis: " " }, { evidenceSha256: "" }]) {
		assert.match(
			admission({ ...roomy, checkpointManifestSha256: "b".repeat(64), replan: { ...replan, ...wrong } }, "auth-2").join(),
			/recalculate the plan/,
		);
	}
	next = { replan, checkpointManifestSha256: "b".repeat(64) };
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
		assert.match(evaluatePodaProjectAdmission({ link: prepared, authorizationReference: used, budget }).join(), /already used/);
	}
	openPodaProjectMission({ link: prepared, missionId: "m1", authorizationReference: "auth-1", budget, at: AT });
	assert.throws(
		() => openPodaProjectMission({ link: prepared, missionId: "m2", authorizationReference: "auth-2", budget, at: AT }),
		/changed after this mission was prepared/,
	);

	const text = readFileSync(path, "utf8");
	writeFileSync(path, text.replace('"newTokens":7000', '"newTokens":70'));
	assert.throws(() => readPodaProjectLedger(path, "observer"), /entry 2 does not continue the chain/);
	assert.match(evaluatePodaProjectAdmission({ link: prepared, authorizationReference: "auth-3", budget }).join(), /does not continue/);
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
	if ((await runDocker(["version", "--format", "{{.Server.Version}}"])).code !== 0) return t.skip("Docker daemon unavailable");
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
			"--pi-package", "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent",
		);
	const ledgerBefore = readFileSync(ledger, "utf8");
	const ran = prepare("step-1", "300000");
	assert.equal(ran.status, 0, ran.stderr);
	const plan = JSON.parse(ran.stdout) as { status: string; alreadySatisfied: string[]; missions: { workUnitIds: string[] }[]; missionFile: string };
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
});

test("after a completed mission the next one needs no new diagnosis, and after a crash it does", () => {
	const run = (status: string | null) => {
		const { link } = project();
		const first = link();
		const opened = openPodaProjectMission({ link: first, missionId: "m1", authorizationReference: "auth-1", budget: { maxGrossTokens: 3000, maxNewTokens: 1000 }, at: AT });
		if (status) closePodaProjectMission({ link: first, opened, status, usage: usage(1000), at: AT });
		const evaluate = (change: Partial<PodaProjectLink> = {}) =>
			evaluatePodaProjectAdmission({ link: link(change), authorizationReference: "auth-2", budget });
		return { evaluate, replan: { afterMissionSha256: opened.sha256, diagnosis: "x", evidenceSha256: "a".repeat(64) } };
	};
	assert.deepEqual(run("completed").evaluate(), []);
	const crashed = run(null);
	assert.match(crashed.evaluate().join(), /ended as unclosed: recalculate/);
	// It left no checkpoint of its own, so the previous one may be used again.
	assert.deepEqual(crashed.evaluate({ replan: crashed.replan }), []);
	assert.match(run("cancelled").evaluate().join(), /ended as cancelled/);
});
