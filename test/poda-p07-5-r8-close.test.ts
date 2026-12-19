/**
 * R8: a mission closes while Docker does not answer. Docker is always a fake here: no daemon is used.
 * A container that Docker did not confirm gone leaves the mission open in its project, with its whole budget taken.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Docker } from "../src/lab.js";
import {
	closePodaProjectMission,
	createPodaProjectLedger,
	evaluatePodaProjectAdmission,
	openPodaProjectMission,
	readPodaProjectLedger,
	summarizePodaProjectLedger,
	type PodaProjectLink,
	type PodaProjectUsage,
} from "../src/poda/p07-5-incremental-missions.js";
import { buildPodaV01DemoMission } from "../src/poda/p07-5-mission-fixtures.js";
import { runPodaV01Mission, type PodaV01MissionResult } from "../src/poda/p07-5-mission-runtime.js";
import { startPodaOperationalBroker } from "../src/poda/p07-5-operational-broker.js";

const AT = "2026-12-18T00:00:00.000Z";
const OK = { code: 0, out: "" };
// Texts of the real docker CLI.
const GONE = { code: 1, out: "[]\nerror: no such object: x" };
const DOWN = { code: 1, out: '[]\nerror during connect: Get "http://127.0.0.1:1/v1.55": connectex: No connection could be made' };
const usageOf = (grossTokens: number, newTokens: number): PodaProjectUsage => ({
	grossTokens, newTokens, turns: 1, generativeProcesses: 1, preventivePauses: 0, verifications: 0, contextReconstructionTokens: 0,
});

/** Answers while the broker is created; `after` answers once the close begins. */
async function stopWith(after: Docker, closeTimeoutMs = 60_000) {
	let closing = false;
	const docker: Docker = async (args, opts) => {
		if (closing) return after(args, opts);
		if (args[0] === "image") return { code: 0, out: `sha256:${"a".repeat(64)}` };
		return args[0] === "logs" ? { code: 0, out: "PODA_BROKER_READY" } : OK;
	};
	const broker = await startPodaOperationalBroker({
		missionDir: mkdtempSync(join(tmpdir(), "poda-r8-")), missionId: "m", sessionId: "s", executionId: "e", expectedModel: "x", modelMaxTokens: 256,
		workerToken: "t".repeat(40), tokenExpiresAtEpochMs: Date.now() + 60_000, deadlineEpochMs: Date.now() + 60_000, tokenTtlMs: 60_000, script: [], docker, closeTimeoutMs,
		requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 8 }, budget: { maxGrossTokens: 60_000, maxNewTokens: 60_000 },
	} as unknown as Parameters<typeof startPodaOperationalBroker>[0]);
	closing = true;
	return broker.stop();
}

test("the broker container counts as removed only when Docker says that it does not exist", async () => {
	const inspect = (answer: { code: number | null; out: string }): Docker => async (args) => (args[0] === "inspect" ? answer : OK);
	assert.equal((await stopWith(inspect(GONE))).containerRemoved, true, "gone");
	assert.equal((await stopWith(inspect(OK))).containerRemoved, false, "still there");
	const down = await stopWith(async () => DOWN);
	assert.deepEqual([down.containerRemoved, down.networkRemoved], [false, false], "daemon down");
	assert.equal((await stopWith(async () => ({ code: null, out: "spawn docker ENOENT" }))).containerRemoved, false, "no docker program");
	assert.equal((await stopWith(async () => { throw new Error("pipe closed"); })).containerRemoved, false, "docker call rejected");
	// The last answer may come after the daemon died in the middle of the close.
	assert.equal((await stopWith(async (args) => (args[0] === "inspect" ? DOWN : OK))).containerRemoved, false, "daemon died before the last question");
});

test("a Docker that never answers does not hold the close: one limit for all its calls", { timeout: 20_000 }, async () => {
	const keepAlive = setInterval(() => {}, 100);
	try {
		const started = Date.now();
		let calls = 0;
		const evidence = await stopWith(() => { calls += 1; return new Promise(() => {}); }, 400);
		assert.equal(evidence.containerRemoved, false);
		assert.ok(Date.now() - started < 3_000, `closed in ${Date.now() - started} ms`);
		assert.equal(calls, 1, "no more calls after the limit");
	} finally {
		clearInterval(keepAlive);
	}
});

const budget = { maxGrossTokens: 60_000, maxNewTokens: 20_000 };

function project(caps = { maxGrossTokens: 100_000, maxNewTokens: 40_000 }) {
	const path = join(mkdtempSync(join(tmpdir(), "poda-r8-project-")), "ledger.jsonl");
	createPodaProjectLedger({ path, projectId: "p", at: AT, history: [{ missionId: "old", authorizationReference: "auth-old", status: "completed", usage: usageOf(10_000, 5_000), source: "test" }] });
	const summary = () => summarizePodaProjectLedger(readPodaProjectLedger(path, "p"));
	const link = (): PodaProjectLink => ({ projectId: "p", ledgerPath: path, expectedHeadSha256: summary().headSha256, caps });
	return { path, summary, link };
}

test("the late report of 9,040 over a reservation of 6,415 is covered, and measured is told from imputed", () => {
	const { summary, link } = project();
	const opened = openPodaProjectMission({ link: link(), missionId: "m1", authorizationReference: "auth-1", budget, at: AT });
	// At the close only the reservation is known. The provider's report of 9,040 arrives later, to a broker nobody could stop.
	closePodaProjectMission({ link: link(), opened, status: "failed", usage: usageOf(6_415, 6_375), confirmed: false, at: AT });
	const after = summary();
	assert.ok(after.committed.grossTokens >= 10_000 + 9_040, `the project counts ${after.committed.grossTokens}`);
	assert.deepEqual(after.unconfirmed, {
		measured: { grossTokens: 6_415, newTokens: 6_375 },
		imputed: { grossTokens: 53_585, newTokens: 13_625 },
	});
	assert.deepEqual(after.committed, { grossTokens: 70_000, newTokens: 25_000 }, "the whole budget once, not added to what was measured");
	assert.equal(after.spent.grossTokens, 10_000, "nothing imputed passes as measured use");
	assert.deepEqual(after.unclosedMissions, ["m1"]);
	assert.equal(after.missions, 2, "the note is not another mission");
	// Writing the same note again changes nothing.
	closePodaProjectMission({ link: link(), opened, status: "failed", usage: usageOf(6_415, 6_375), confirmed: false, at: AT });
	assert.deepEqual(summary().committed, after.committed);
});

test("a mission measured above its own budget counts with what was measured", () => {
	const { summary, link } = project();
	const opened = openPodaProjectMission({ link: link(), missionId: "m1", authorizationReference: "auth-1", budget, at: AT });
	closePodaProjectMission({ link: link(), opened, status: "failed", usage: usageOf(62_625, 12_000), confirmed: false, at: AT });
	assert.deepEqual(summary().committed, { grossTokens: 10_000 + 62_625, newTokens: 5_000 + 20_000 });
	assert.deepEqual(summary().unconfirmed.imputed, { grossTokens: 0, newTokens: 8_000 });
});

test("a later confirmed close replaces the imputed budget with the measured use", () => {
	const { summary, link } = project();
	const opened = openPodaProjectMission({ link: link(), missionId: "m1", authorizationReference: "auth-1", budget, at: AT });
	closePodaProjectMission({ link: link(), opened, status: "failed", usage: usageOf(6_415, 6_375), confirmed: false, at: AT });
	closePodaProjectMission({ link: link(), opened, status: "failed", usage: usageOf(9_040, 9_000), at: AT });
	assert.deepEqual(summary().committed, { grossTokens: 19_040, newTokens: 14_000 });
	assert.deepEqual([summary().unclosedMissions, summary().unconfirmed.imputed.grossTokens], [[], 0]);
});

/** A whole mission with a fake Docker. The stand-in broker confirms its figures; Docker dies when the close begins. */
async function missionWith(dockerAtClose: (args: string[]) => { code: number | null; out: string }) {
	const root = mkdtempSync(join(tmpdir(), "poda-r8-mission-"));
	const repo = join(root, "verifier");
	mkdirSync(repo);
	for (const name of ["p07-5-candidate-executor.cjs", "p07-5-protected-evaluator.cjs"]) cpSync(join(process.cwd(), "src", "poda", "verifier", name), join(repo, name));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q");
	git("add", ".");
	git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "v");
	const pi = join(root, "pi");
	mkdirSync(join(pi, "dist", "core"), { recursive: true });
	writeFileSync(join(pi, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.10.0", type: "module", bin: { pi: "dist/cli.js" } }));
	writeFileSync(join(pi, "dist", "cli.js"), "");

	const ledger = project({ maxGrossTokens: 100_000, maxNewTokens: 100_000 });
	const spec = {
		...buildPodaV01DemoMission({
			missionId: "poda-r8", verifierRepoRoot: repo, approvedRevisionRef: "t", approvedRevisionSha: git("rev-parse", "HEAD"),
			candidateExecutorArtifactPath: "p07-5-candidate-executor.cjs", evaluatorArtifactPath: "p07-5-protected-evaluator.cjs",
			piPackageDir: pi, operatorId: "op", authorizationReference: "auth-r8", imageTag: "node:24",
		}),
		project: ledger.link(),
	};
	const missions = join(root, "missions");
	const find = (name: string): string | null => {
		const dir = existsSync(missions) ? readdirSync(missions)[0] : undefined;
		return dir && existsSync(join(missions, dir, name)) ? join(missions, dir, name) : null;
	};
	const commands = (): Array<{ cmd: string; id?: number }> => {
		const path = find("broker-control");
		const file = path ? join(path, "commands.jsonl") : "";
		return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
	};
	const standIn = setInterval(() => {
		const sync = commands().filter((command) => command.cmd === "sync").at(-1);
		const state = find("broker-state");
		if (sync && state) writeFileSync(join(state, "status.json"), JSON.stringify({ upstreamMode: "fake_script", syncId: sync.id, active: 0, budget: { settledGross: 6_415, settledNewTokens: 6_375 } }));
	}, 10);
	const docker: Docker = async (args) => {
		if (commands().some((command) => command.cmd === "close")) return dockerAtClose(args);
		if (args[0] === "image") return { code: 0, out: `sha256:${"a".repeat(64)}` };
		if (args[0] === "logs") return { code: 0, out: "PODA_BROKER_READY" };
		return args[0] === "inspect" ? GONE : OK;
	};
	try {
		const result = await runPodaV01Mission({ spec, operatorId: "op", authorizationReference: "auth-r8", missionRootDir: missions, docker });
		assert.notEqual(result.status, "rejected", JSON.stringify(result.reasons));
		return { result: result as PodaV01MissionResult, ledger, budget: spec.missionContract.budget, state: find("broker-state")! };
	} finally {
		clearInterval(standIn);
	}
}

test("a mission whose broker was not confirmed removed takes its whole budget, and the next launch cannot reuse it", async () => {
	const { result, ledger, budget: own, state } = await missionWith(() => DOWN);
	const { committed, spent, unconfirmed, unclosedMissions } = ledger.summary();
	assert.equal(result.broker.cleanup?.containerRemoved, false);
	assert.equal(result.status, "failed");
	assert.match(result.reasons.join("\n"), /not confirmed removed/);
	assert.deepEqual([result.ledger.usage.grossTokens, result.ledger.usage.newTokens], [6_415, 6_375], "measured use stays as measured");
	assert.deepEqual(result.ledger.imputed, { grossTokens: own.maxGrossTokens - 6_415, newTokens: own.maxNewTokens - 6_375 });
	assert.deepEqual(unclosedMissions, ["poda-r8"]);
	assert.equal(spent.grossTokens, 10_000);
	assert.deepEqual(unconfirmed.measured, { grossTokens: 6_415, newTokens: 6_375 });
	assert.deepEqual(committed, { grossTokens: 10_000 + own.maxGrossTokens, newTokens: 5_000 + own.maxNewTokens });

	// The broker nobody stopped settles the provider's report now. The project already counts more than that.
	appendFileSync(join(state, "accounting.jsonl"), `${JSON.stringify({ requestId: "late", settlement: "observed_provider_usage", usage: { gross: 9_040, newTokens: 9_000 } })}\n`);
	assert.ok(ledger.summary().committed.grossTokens >= 10_000 + 9_040);

	// Only the measured use would leave room for this one: the part nobody confirmed is not available.
	const room = 100_000 - committed.grossTokens;
	const ask = (maxGrossTokens: number) => evaluatePodaProjectAdmission({ link: ledger.link(), missionId: "next", authorizationReference: "auth-next", budget: { maxGrossTokens, maxNewTokens: 1 } }).join("\n");
	assert.ok(room + 1 + 6_415 + 10_000 <= 100_000, "it would fit next to the measured use");
	assert.match(ask(room + 1), /project cap for gross tokens exceeded/);
	assert.doesNotMatch(ask(room), /project cap/);
	assert.match(ask(room), /ended as unclosed: recalculate the plan/, "and it needs a new plan from the evidence");
});

test("control: with the removal confirmed, the mission closes with its measured use and imputes nothing", async () => {
	const { result, ledger } = await missionWith((args) => (args[0] === "inspect" ? GONE : OK));
	assert.equal(result.broker.cleanup?.containerRemoved, true);
	assert.equal(result.ledger.imputed ?? null, null);
	assert.deepEqual(ledger.summary().unclosedMissions, []);
	assert.equal(ledger.summary().committed.grossTokens, 10_000 + 6_415);
});
