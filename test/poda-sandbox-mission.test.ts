import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPodaV01CancellationMission, buildPodaV01DemoMission } from "../src/poda/p07-5-mission-fixtures.js";
import { runPodaV01Mission, type PodaV01MissionResult } from "../src/poda/p07-5-mission-runtime.js";
import { podaSandboxAvailable, podaSandboxShell } from "../src/poda/sandbox/windows-sandbox.js";

/** The installed Pi 1.10 package, wherever npm keeps it on this machine; null when it is not there. */
function piPackage(): string | null {
	if (process.platform !== "win32") return null;
	const root = spawnSync("npm.cmd", ["root", "-g"], { encoding: "utf8", shell: true, timeout: 30_000 });
	const dir = join((root.stdout ?? "").trim(), "@earendil-works", "pi-coding-agent");
	if (root.status !== 0 || !existsSync(join(dir, "package.json"))) return null;
	return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: string }).version === "1.10.0" ? dir : null;
}

const pi = process.platform === "win32" && podaSandboxAvailable() && podaSandboxShell() !== null ? piPackage() : null;
const skip = pi ? false : "needs Windows, poda-sandbox.exe, poda-sh.exe and Pi 1.10.0";

function options(root: string) {
	const repo = join(root, "verifier-repo");
	mkdirSync(join(repo, "verifier"), { recursive: true });
	for (const file of ["p07-5-candidate-executor.cjs", "p07-5-protected-evaluator.cjs"]) {
		cpSync(join(process.cwd(), "src", "poda", "verifier", file), join(repo, "verifier", file));
	}
	execFileSync("git", ["init", "-q"], { cwd: repo });
	execFileSync("git", ["add", "."], { cwd: repo });
	execFileSync("git", ["-c", "user.name=poda-test", "-c", "user.email=poda@example.invalid", "commit", "-qm", "verifier artifacts"], { cwd: repo });
	return {
		verifierRepoRoot: repo,
		approvedRevisionRef: "poda-sandbox-mission-test",
		approvedRevisionSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
		candidateExecutorArtifactPath: "verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "verifier/p07-5-protected-evaluator.cjs",
		piPackageDir: pi!,
		operatorId: "operator-test",
		authorizationReference: "PODA-SANDBOX-MISSION-TEST",
		isolation: "poda-sandbox" as const,
	};
}

function asResult(value: PodaV01MissionResult | { status: string; reasons?: readonly string[] }): PodaV01MissionResult {
	assert.notEqual(value.status, "rejected", (value.reasons ?? []).join("; "));
	return value as PodaV01MissionResult;
}

test("a whole mission runs in PODA's sandbox, with no Docker: two Pi turns, memory, session recovery, verification and clean shutdown", { skip, timeout: 600_000 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-mission-"));
	try {
		const base = options(root);
		// An approved dependency tree: the mission copies it plain beside the workspace and removes the copy at the end.
		const deps = join(root, "approved", "node_modules");
		mkdirSync(join(deps, "tiny-dep"), { recursive: true });
		writeFileSync(join(deps, "tiny-dep", "package.json"), '{"name":"tiny-dep","version":"1.0.0","main":"index.js"}');
		writeFileSync(join(deps, "tiny-dep", "index.js"), "module.exports = 42;");
		const demo = buildPodaV01DemoMission({ ...base, missionId: "poda-sandbox-mission" });
		const result = asResult(
			await runPodaV01Mission({
				spec: { ...demo, executor: { ...demo.executor, dependencySourceDir: deps } },
				operatorId: base.operatorId,
				authorizationReference: base.authorizationReference,
				missionRootDir: join(root, "missions"),
				// Any call to Docker is a defect here: the mission must not need it.
				docker: async (args) => {
					throw new Error(`Docker was called: docker ${args.join(" ")}`);
				},
			}),
		);
		assert.equal(result.status, "completed", result.reasons.join("; "));
		assert.equal(result.turns.length, 2);
		assert.equal(result.turns[0].nativeSessionId, result.turns[1].nativeSessionId);
		assert.equal(result.memory.secondTurnSessionRecovered, true);
		assert.equal(result.memory.mountedReadOnly, true);
		assert.equal(result.memory.controllerOwnedWrites, true);
		assert.equal(result.verification?.passed, true);
		assert.equal(result.pellizco?.status, "independent_verdict_pass");
		assert.equal(result.broker.realProviderCalls, 0);
		assert.equal(result.broker.requests.filter((record) => record.status === "completed").length, 3);

		assert.equal(result.isolation.runtime, "poda-sandbox");
		assert.equal(result.isolation.dockerInspectedPerTurn, true);
		assert.equal(result.isolation.piPackageMountedReadOnly, true);
		assert.equal(result.isolation.hostFallbackUsed, false);
		assert.equal(result.isolation.realCredentialsInWorker, false);
		assert.equal(result.isolation.leftoversFound, false);
		assert.equal(result.containers.length, 0);
		assert.equal(existsSync(join(result.missionDir!, "node_modules")), false, "the plain dependency copy was left behind");
		assert.ok(result.sandboxTurns?.every((turn) => turn.run?.granted.some((grant) => !grant.write && /node_modules$/.test(grant.path))));
		assert.equal(result.sandboxTurns?.length, 2);
		for (const turn of result.sandboxTurns ?? []) {
			assert.equal(turn.run?.appContainer, true);
			assert.equal(turn.run?.cleaned, true);
			assert.equal(turn.run?.processesAfterTheJobEnded, 0);
			assert.equal(turn.hostFallbackUsed, false);
			assert.ok(turn.run?.envKeys.includes("PODA_WORKER_TOKEN"));
		}

		const journal = readFileSync(result.journalPath!, "utf8");
		// The arm read where it is, kept in the evidence as Docker keeps it; the other arm is not there.
		assert.match(journal, /"toolName":"read","path":"\/memory\/mission-note\.txt","isError":false/);
		assert.match(journal, /"toolName":"read","path":"\/memory\/other-arm\.txt","isError":true/);
		assert.match(journal, /mission_finished/);
		assert.equal(journal.includes("You are PODA's isolated observer worker"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a sandboxed mission that is cancelled revokes the worker's token, and the broker refuses it through its pipe", { skip, timeout: 600_000 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-cancel-"));
	try {
		const base = options(root);
		const result = asResult(
			await runPodaV01Mission({
				spec: buildPodaV01CancellationMission({ ...base, missionId: "poda-sandbox-cancel", cancelMode: "stream" }),
				operatorId: base.operatorId,
				authorizationReference: base.authorizationReference,
				missionRootDir: join(root, "missions"),
				docker: async (args) => {
					throw new Error(`Docker was called: docker ${args.join(" ")}`);
				},
			}),
		);
		assert.equal(result.status, "cancelled", result.reasons.join("; "));
		const probe = result.broker.tokenRevocationEvidence as { status?: number; body?: string; isolation?: string; cleaned?: boolean } | null;
		assert.equal(probe?.status, 401, JSON.stringify(probe));
		// Refused because it was revoked: an expired or wrong token is refused with 401 too.
		assert.match(probe?.body ?? "", /capability token revoked/);
		assert.equal(probe?.cleaned, true);
		assert.equal(probe?.isolation, "poda-sandbox");
		const { stderrTail: _tail, granted: _granted, ...run } = result.sandboxTurns?.[0]?.run ?? ({} as Record<string, unknown>);
		assert.equal(result.isolation.leftoversFound, false, JSON.stringify({ run, broker: result.broker.cleanup }));
		assert.equal(result.sandboxTurns?.[0]?.run?.cleaned, true);
		assert.equal(result.sandboxTurns?.[0]?.run?.forcedTermination, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a mission that asks for PODA's sandbox where there is none is refused, without falling back to Docker", { skip: process.platform === "win32" && podaSandboxAvailable() ? "the sandbox is available here" : false }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-refused-"));
	try {
		const base = { ...options(root), piPackageDir: join(root, "no-pi") };
		const result = await runPodaV01Mission({
			spec: buildPodaV01DemoMission({ ...base, missionId: "poda-sandbox-refused" }),
			operatorId: base.operatorId,
			authorizationReference: base.authorizationReference,
			missionRootDir: join(root, "missions"),
			docker: async (args) => {
				throw new Error(`Docker was called: docker ${args.join(" ")}`);
			},
		});
		assert.equal(result.status, "rejected");
		assert.ok((result as { reasons: readonly string[] }).reasons.some((reason) => /PODA's sandbox needs Windows/.test(reason)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
