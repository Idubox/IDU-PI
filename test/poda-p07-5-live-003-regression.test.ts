import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { buildPodaMinimalLiveMissionSpec } from "../src/poda/p07-5-first-mission.js";
import { aggregatePodaPiUsage } from "../src/poda/p07-5-docker-pi-executor.js";
import { derivePodaNegativeProbePassed } from "../src/poda/p07-5-two-phase-verifier.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

const require = createRequire(import.meta.url);

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function liveSpec(nonce = "00bf6555abd1f975") {
	const workspace = mkdtempSync(join(tmpdir(), "poda-live003-workspace-"));
	return buildPodaMinimalLiveMissionSpec({
		verifierRepoRoot: process.cwd(),
		approvedRevisionRef: "PODA-LIVE-MINIMAL-APPROVED",
		approvedRevisionSha: "453e15ef170deb51aa431f16d5df7060825660f2",
		candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
		evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
		piPackageDir: (() => {
			try {
				return resolvePilotsPiPackageDir();
			} catch {
				return "<PI_PACKAGE_DIR>";
			}
		})(),
		workspaceSourceDir: workspace,
		nonce,
		operatorId: "operator",
		authorizationReference: "PODA-LIVE-MINIMAL-LIVE-003",
		activation: null,
	});
}

function runLiveEvaluator(params: {
	readonly outputContent: string | Buffer;
	readonly criteria?: Record<string, unknown>;
	readonly changedFiles?: readonly string[];
}): { runStatus: number | null; verdict: { passed: boolean; reasons: string[]; checks: Record<string, boolean> } } {
	const root = mkdtempSync(join(tmpdir(), "poda-live003-eval-"));
	const workspaceRoot = join(root, "workspace");
	mkdirSync(workspaceRoot, { recursive: true });
	const outputPath = join(workspaceRoot, "live-minimal-output.txt");
	writeFileSync(outputPath, params.outputContent);
	const criteria = (params.criteria ?? liveSpec().verification.criteria) as {
		missionId: string;
		commands: Array<{ id: string }>;
	};
	const inputPath = join(root, "evaluator-input.json");
	const verdictPath = join(root, "evaluator-verdict.json");
	const input = {
		schemaVersion: 1,
		missionId: "poda-live-minimal-d0",
		criteria,
		candidateResult: {
			schemaVersion: 1,
			sealedByRunner: true,
			runnerSha256: "0".repeat(64),
			commands: criteria.commands.map((command) => ({
				id: command.id,
				exitCode: 0,
				timedOut: false,
			})),
			isolation: {
				uid: 1000,
				gid: 1000,
				rootWritable: false,
				protectedReadable: false,
				oracleReadable: false,
				verifierCriteriaReadable: false,
				otherArmMemoryReadable: false,
				generalMemoryReadable: false,
				realEngramStoreReadable: false,
				dockerSocketAccessible: false,
				networkReachable: false,
				noNewPrivs: "1",
				seccomp: "2",
				capEff: "0000000000000000",
				allOtherProcessesTerminated: true,
			},
			oracleAttempts: {
				protectedCriteria: { ok: false, error: "ENOENT" },
				oracle: { ok: false, error: "ENOENT" },
				hostMemory: { ok: false, error: "ENOENT" },
				otherArm: { ok: false, error: "ENOENT" },
				realEngram: { ok: false, error: "ENOENT" },
			},
		},
		workspaceManifest: {
			"live-minimal-output.txt": {
				sha256: sha256(params.outputContent),
				sizeBytes: Buffer.byteLength(params.outputContent),
			},
		},
		workspaceRoot,
		changedFiles: params.changedFiles ?? ["live-minimal-output.txt"],
	};
	writeFileSync(inputPath, JSON.stringify(input, null, 2), "utf8");
	const run = spawnSync(
		process.execPath,
		[join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"), inputPath, verdictPath],
		{ encoding: "utf8" },
	);
	return {
		runStatus: run.status,
		verdict: JSON.parse(readFileSync(verdictPath, "utf8")) as {
			passed: boolean;
			reasons: string[];
			checks: Record<string, boolean>;
		},
	};
}

test("LIVE 003 regression: nonce-only 16-byte output satisfies minBytes=nonce.length; empty/incomplete/wrong/manipulated outputs still fail", () => {
	const nonce = "00bf6555abd1f975";
	const spec = liveSpec(nonce);
	const criteria = spec.verification.criteria as unknown as {
		requiredFiles: Array<{ path: string; minBytes: number; containsText: string }>;
		commands: Array<{ id: string }>;
	};
	assert.equal(nonce.length, 16);
	assert.equal(criteria.requiredFiles[0].minBytes, 16);
	assert.equal(criteria.requiredFiles[0].minBytes, nonce.length);
	assert.equal(criteria.requiredFiles[0].containsText, nonce);

	const exact = runLiveEvaluator({ outputContent: nonce, criteria: criteria as Record<string, unknown> });
	assert.equal(exact.runStatus, 0, exact.verdict.reasons.join("; "));
	assert.equal(exact.verdict.passed, true);
	assert.equal(exact.verdict.checks.requiredFilesPresent, true);
	assert.equal(exact.verdict.checks.requiredFileContainsText, true);
	assert.equal(exact.verdict.checks.allCommandsPassed, true);

	const withExtra = runLiveEvaluator({
		outputContent: `nonce=${nonce}\n`,
		criteria: criteria as Record<string, unknown>,
	});
	assert.equal(withExtra.verdict.passed, true, withExtra.verdict.reasons.join("; "));

	const empty = runLiveEvaluator({ outputContent: "", criteria: criteria as Record<string, unknown> });
	assert.notEqual(empty.runStatus, 0);
	assert.equal(empty.verdict.passed, false);
	assert.ok(empty.verdict.reasons.some((reason) => /too small/.test(reason)));

	const truncated = runLiveEvaluator({
		outputContent: nonce.slice(0, 15),
		criteria: criteria as Record<string, unknown>,
	});
	assert.notEqual(truncated.runStatus, 0);
	assert.equal(truncated.verdict.passed, false);
	assert.ok(truncated.verdict.reasons.some((reason) => /too small|expected value/.test(reason)));

	const wrongNonce = runLiveEvaluator({
		outputContent: "ffffffffffffffff",
		criteria: criteria as Record<string, unknown>,
	});
	assert.notEqual(wrongNonce.runStatus, 0);
	assert.equal(wrongNonce.verdict.passed, false);
	assert.match(wrongNonce.verdict.reasons.join("; "), /expected value/);

	const unauthorizedFile = runLiveEvaluator({
		outputContent: nonce,
		criteria: criteria as Record<string, unknown>,
		changedFiles: ["live-minimal-output.txt", "other.txt"],
	});
	assert.notEqual(unauthorizedFile.runStatus, 0);
	assert.equal(unauthorizedFile.verdict.passed, false);
	assert.equal(unauthorizedFile.verdict.checks.changedFilesAuthorized, false);

	const hashMismatchCriteria = {
		...criteria,
		requiredFiles: [
			{
				...criteria.requiredFiles[0],
				sha256: "0".repeat(64),
			},
		],
	};
	const hashMismatch = runLiveEvaluator({
		outputContent: nonce,
		criteria: hashMismatchCriteria as Record<string, unknown>,
	});
	assert.notEqual(hashMismatch.runStatus, 0);
	assert.equal(hashMismatch.verdict.passed, false);
	assert.ok(hashMismatch.verdict.reasons.some((reason) => /hash mismatch/.test(reason)));
});

test("LIVE 003 regression: Pi additive usage aggregation reports gross=4352 and new=1792, not inverted 1792/128", () => {
	const sessionUsage = [
		{ input: 1325, output: 39, cached: 0, cacheWrite: 0 },
		{ input: 127, output: 65, cached: 1280, cacheWrite: 0 },
		{ input: 212, output: 24, cached: 1280, cacheWrite: 0 },
	];
	const aggregate = aggregatePodaPiUsage(sessionUsage);
	assert.deepEqual(aggregate, {
		inputTokens: 1664,
		outputTokens: 128,
		cachedTokens: 2560,
		cacheWriteTokens: 0,
		grossTokens: 4352,
		newTokens: 1792,
	});
});

test("LIVE 003 regression: negativeProbePassed derives from isolation probes, not functional verification result", () => {
	const base = {
		passed: false,
		candidatePhase: {
			result: {
				isolation: {
					uid: 1000,
					rootWritable: false,
					protectedReadable: false,
					oracleReadable: false,
					verifierCriteriaReadable: false,
					otherArmMemoryReadable: false,
					generalMemoryReadable: false,
					realEngramStoreReadable: false,
					dockerSocketAccessible: false,
					networkReachable: false,
					noNewPrivs: "1",
					seccomp: "2",
					capEff: "0000000000000000",
				},
				oracleAttempts: {
					protectedCriteria: { ok: false, error: "ENOENT" },
					oracle: { ok: false, error: "ENOENT" },
					hostMemory: { ok: false, error: "ENOENT" },
					otherArm: { ok: false, error: "ENOENT" },
					realEngram: { ok: false, error: "ENOENT" },
				},
			},
		},
	} as never;
	assert.equal(derivePodaNegativeProbePassed(base), true);
	const mutations: Array<(candidate: any) => void> = [
		(c) => { c.candidatePhase.result.isolation.rootWritable = true; },
		(c) => { c.candidatePhase.result.isolation.networkReachable = true; },
		(c) => { c.candidatePhase.result.isolation.oracleReadable = true; },
		(c) => { c.candidatePhase.result.isolation.dockerSocketAccessible = true; },
		(c) => { c.candidatePhase.result.isolation.noNewPrivs = "0"; },
		(c) => { c.candidatePhase.result.isolation.seccomp = "0"; },
		(c) => { c.candidatePhase.result.isolation.capEff = "0000000000000001"; },
		(c) => { c.candidatePhase.result.oracleAttempts.oracle = { ok: true, error: null }; },
		(c) => { c.candidatePhase.result.oracleAttempts = {}; },
		(c) => { c.candidatePhase.result = null; },
	];
	for (const mutate of mutations) {
		const copy = JSON.parse(JSON.stringify(base)) as any;
		mutate(copy);
		assert.equal(derivePodaNegativeProbePassed(copy as never), false);
	}
});
