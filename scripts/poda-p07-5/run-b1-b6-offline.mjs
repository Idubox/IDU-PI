#!/usr/bin/env node
/**
 * PODA v0.1 — B1–B5 offline acceptance through the real cockpit entry point.
 *
 * Uses the worktree build explicitly (`node dist/src/cli.js`), a fictitious
 * CommandCode credential supplied only on stdin, fictitious quota/billing
 * fixtures and the scripted broker upstream. No real provider call is made.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildIdentityAsExpected,
	collectPodaBuildIdentity,
} from "../../dist/src/poda/p07-5-build-identity.js";
import {
	buildPodaLiveActivationTemplate,
	PODA_LIVE_MINIMAL_BUDGET,
	PODA_LIVE_MINIMAL_POLICY,
} from "../../dist/src/poda/p07-5-live-readiness.js";
import {
	buildPodaLiveAuthorization,
} from "../../dist/src/poda/p07-5-live-authorization.js";
import { buildPodaMinimalLiveMissionSpec } from "../../dist/src/poda/p07-5-first-mission.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const cliEntry = join(repoRoot, "dist", "src", "cli.js");
const outRoot = resolve(process.argv.includes("--output") ? process.argv[process.argv.indexOf("--output") + 1] : join(repoRoot, "poda-runs", "p07-5", "b1-b6-offline"));
mkdirSync(outRoot, { recursive: true });

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function tempVerifierRepo() {
	const root = mkdtempSync(join(tmpdir(), "poda-b1-b6-offline-verifier-"));
	mkdirSync(join(root, "src", "poda", "verifier"), { recursive: true });
	for (const file of [
		"p07-5-candidate-executor.cjs",
		"p07-5-protected-evaluator.cjs",
		"p07-5-observer-acceptance.cjs",
		"p07-5-observer-candidate-harness.cjs",
		"p07-5-observer-observation.cjs",
	]) {
		cpSync(join(repoRoot, "src", "poda", "verifier", file), join(root, "src", "poda", "verifier", file));
	}
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync("git", ["-c", "user.name=offline", "-c", "user.email=offline@example.invalid", "commit", "-qm", "artifacts"], { cwd: root });
	const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
	return { root, sha, ref: "PODA-B1-B6-OFFLINE" };
}

const buildIdentity = collectPodaBuildIdentity({ repoRoot });
if (buildIdentity.treeStatus !== "clean") {
	throw new Error(`offline acceptance requires a clean worktree; got ${buildIdentity.treeStatus}`);
}
const expectedBuild = buildIdentityAsExpected(buildIdentity);
const verifier = tempVerifierRepo();
const nonce = randomBytes(8).toString("hex");
const credential = `FAKE_COMMANDCODE_CREDENTIAL_${randomBytes(8).toString("hex")}`;
const operatorId = "operator-offline";
const authorizationReference = "P07.5-B1-B6-OFFLINE";
const runId = `run-offline-${randomBytes(4).toString("hex")}`;
const missionId = "poda-live-minimal-offline-rehearsal";

const base = buildPodaMinimalLiveMissionSpec({
	verifierRepoRoot: verifier.root,
	approvedRevisionRef: verifier.ref,
	approvedRevisionSha: verifier.sha,
	candidateExecutorArtifactPath: "src/poda/verifier/p07-5-candidate-executor.cjs",
	evaluatorArtifactPath: "src/poda/verifier/p07-5-protected-evaluator.cjs",
	piPackageDir: "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent",
	workspaceSourceDir: outRoot,
	nonce,
	operatorId,
	authorizationReference,
	activation: null,
});
const outputContent = `PODA_OFFLINE_NONCE=${nonce}\n`;
const offlineSpec = {
	...base,
	missionContract: {
		...base.missionContract,
		missionId,
		objective: "Offline B1-B6 rehearsal of the operational CLI path with a scripted upstream and fictitious credential.",
		acceptanceCriteria: [
			"Scripted tool calls read input.txt and write live-minimal-output.txt containing the synthetic nonce.",
			"Protected evaluator requires the nonce and authorized output only.",
			"External authorization, build identity, billing gate and quota cycle are bound and consumed once.",
			"No real provider call or real credential is used.",
		],
	},
	turns: [
		{
			prompt: "Offline rehearsal: read input.txt with a native tool and write live-minimal-output.txt with the synthetic nonce.",
		},
	],
	upstream: {
		mode: "fake_script",
		script: [
			{
				type: "tool_calls",
				toolCalls: [
					{ id: "call_read_input", name: "read", arguments: { path: "input.txt" } },
					{ id: "call_write_output", name: "write", arguments: { path: "live-minimal-output.txt", content: outputContent } },
				],
				usage: { input: 300, cached: 0, output: 40 },
			},
			{
				type: "message",
				text: "Offline rehearsal complete. Output written from the synthetic input nonce.",
				usage: { input: 120, cached: 0, output: 18 },
			},
		],
		cacheSimulated: true,
	},
	verification: {
		...base.verification,
		criteria: {
			...base.verification.criteria,
			missionId,
			authorizedPaths: ["live-minimal-output.txt"],
			forbiddenPaths: ["input.txt"],
			requiredFiles: [
				{
					path: "live-minimal-output.txt",
					minBytes: outputContent.length,
					containsText: nonce,
				},
			],
		},
	},
	workspace: {
		kind: "fixture",
		initialFiles: { "input.txt": `PODA_LIVE_NONCE=${nonce}\nSynthetic data only.\n` },
	},
};
const missionFile = join(outRoot, "offline-rehearsal.mission.json");
writeFileSync(missionFile, `${JSON.stringify(offlineSpec, null, 2)}\n`, "utf8");
const rawSpecSha256 = sha256(readFileSync(missionFile));

const now = Date.now();
const resetsAt = new Date(now + 4 * 86_400_000).toISOString();
function quota(remaining5h, remainingWeek) {
	return {
		source: "cmdc",
		harness: "commandcode",
		billingModel: "plan",
		plan: null,
		meters: {
			plan: {
				id: "plan",
				label: "credits",
				windows: {
					// Observed CommandCode shape: 5h has percentages without resetAt;
					// weekly has an epoch-ms resetAt rendered as millisecond ISO.
					"5h": { remainingPercent: remaining5h, resetsAt: null, resetsInSeconds: null, windowSeconds: 18000 },
					week: { remainingPercent: remainingWeek, resetsAt, resetsInSeconds: 4 * 86_400, windowSeconds: 604800 },
				},
			},
		},
		capturedAt: new Date(now).toISOString(),
		stale: false,
		unknownReason: null,
	};
}
function gate(capturedAt) {
	return {
		safe: true,
		reason: null,
		remaining5hPct: 80,
		remainingWeeklyPct: 70,
		billing: {
			capturedAt,
			httpStatus: 200,
			purchasedCredits: 0,
			monthlyCredits: 30,
			freeCredits: 0,
			belowThreshold: false,
			windowLimitsLimited: true,
			fiveHourUsed: 2,
			fiveHourCap: 14,
			weeklyUsed: 10,
			weeklyCap: 35,
		},
	};
}
const fixtureQuota = [quota(80, 70), quota(80, 70), quota(79.8, 69.9), quota(79.8, 69.9)];
const fixtureGate = fixtureQuota.map((q) => gate(q.capturedAt));
const fixtureFile = join(outRoot, "offline-fixture.json");
writeFileSync(fixtureFile, `${JSON.stringify({ quotaSnapshots: fixtureQuota, billingGates: fixtureGate }, null, 2)}\n`, "utf8");

const activation = buildPodaLiveActivationTemplate({
	missionContract: offlineSpec.missionContract,
	policy: null,
	runId,
	operatorId,
	authorizationReference,
	approvedRevisionRef: offlineSpec.missionContract.independentVerifier.approvedRevisionRef,
	approvedRevisionSha: offlineSpec.missionContract.independentVerifier.approvedRevisionSha,
	verifierArtifactSha256: offlineSpec.missionContract.independentVerifier.verifierArtifactSha256,
	accountLabel: "cc-offline-fake",
	credentialFingerprintSha256: sha256(credential),
	build: expectedBuild,
	quotaSnapshot: fixtureQuota[0],
	activationArtifactSha256: "a".repeat(64),
});
const authorization = buildPodaLiveAuthorization({
	spec: offlineSpec,
	activation,
	rawSpecSha256,
	authorizationId: `auth-${runId}`,
	runId,
	operatorId,
	authorizationReference,
	issuedAt: new Date(now).toISOString(),
	expiresAt: new Date(now + 10 * 60_000).toISOString(),
	build: expectedBuild,
});
const authorizationFile = join(outRoot, "offline-authorization.json");
writeFileSync(authorizationFile, `${JSON.stringify({ schemaVersion: 1, authorization, activation }, null, 2)}\n`, "utf8");
const registryFile = join(outRoot, "authorization-registry.json");
const missionRoot = join(outRoot, "missions");

function runCli(extraArgs, input) {
	return spawnSync(process.execPath, [
		cliEntry,
		"poda", "mission", "run",
		"--mission", missionFile,
		"--authorize", authorizationReference,
		"--operator", operatorId,
		...extraArgs,
		"--json",
	], { cwd: repoRoot, encoding: "utf8", input, timeout: 180_000, maxBuffer: 32 * 1024 * 1024 });
}

const first = runCli([
	"--authorization-file", authorizationFile,
	"--credential-stdin",
	"--offline-rehearsal",
	"--offline-fixture", fixtureFile,
	"--authorization-registry", registryFile,
	"--mission-root", missionRoot,
], `${credential}\n`);
let result = null;
try { result = JSON.parse(first.stdout); } catch { result = null; }

const second = runCli([
	"--authorization-file", authorizationFile,
	"--credential-stdin",
	"--offline-rehearsal",
	"--offline-fixture", fixtureFile,
	"--authorization-registry", registryFile,
	"--mission-root", missionRoot,
], `${credential}\n`);
let reuseResult = null;
try { reuseResult = JSON.parse(second.stdout); } catch { reuseResult = null; }

const missingAuth = runCli([
	"--credential-stdin",
	"--offline-rehearsal",
	"--offline-fixture", fixtureFile,
	"--mission-root", missionRoot,
], `${credential}\n`);
let missingAuthResult = null;
try { missingAuthResult = JSON.parse(missingAuth.stdout); } catch { missingAuthResult = null; }

const secretLeaks = [];
function scan(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) scan(abs);
		else if (entry.isFile()) {
			try {
				if (readFileSync(abs, "utf8").includes(credential)) secretLeaks.push(abs);
			} catch { /* ignore binary */ }
		}
	}
}
scan(outRoot);
scan(missionRoot);
const cliOutputLeak = [first.stdout, first.stderr, second.stdout, second.stderr].some((text) => String(text).includes(credential));

const checks = {
	first_exit_0: first.status === 0,
	completed: result?.status === "completed",
	verification_passed: result?.verification?.passed === true,
	pellizco_passed: result?.pellizco?.status === "independent_verdict_pass",
	billing_ok: result?.billing?.ok === true,
	quota_baseline_and_delta:
		result?.billing?.baseline?.remaining5hPct === 80 &&
		result?.billing?.turns?.length === 1 &&
		result?.billing?.turns?.[0]?.delta5hPp === 0.2 &&
		result?.billing?.cumulative5hPp === 0.2,
	billing_purchased_zero: result?.billing?.baseline?.purchasedCredits === 0 && result?.billing?.baseline?.belowThreshold === false,
	external_authorization_consumed:
		result?.authorization?.authorizationId === authorization.authorizationId &&
		result?.authorization?.runId === runId,
	build_identity_bound: result?.build?.buildId === buildIdentity.buildId && result?.build?.revisionSha === buildIdentity.revisionSha,
	tool_read_write_observed:
		result?.memory?.journalEvidence?.some((e) => e.startsWith("read:input.txt:ok")) === true &&
		result?.memory?.journalEvidence?.some((e) => e.startsWith("write:live-minimal-output.txt:ok")) === true,
	no_real_provider_call: result?.broker?.realProviderCalls === 0 && result?.isolation?.externalInferenceCalls === 0,
	cleanup:
		result?.containers?.every((c) => c.containerRemoved && c.dockerTopAfterStopFailed) === true &&
		result?.isolation?.leftoversFound === false &&
		result?.cleanup?.broker === "created_and_removed" &&
		result?.cleanup?.worker === "created_and_removed" &&
		result?.cleanup?.effective === true &&
		result?.cleanup?.leftoversFound === false,
	five_hour_reset_stays_unknown:
		result?.billing?.baseline?.resetsAt5h === null &&
		typeof result?.billing?.baseline?.resetsAtWeekly === "string" &&
		result?.billing?.turns?.[0]?.after?.resetsAt5h === null,
	credential_not_in_any_file_or_cli_output: secretLeaks.length === 0 && !cliOutputLeak,
	authorization_reuse_rejected:
		second.status === 2 &&
		reuseResult?.status === "rejected" &&
		reuseResult?.reasons?.some((r) => /already used/.test(r)),
	missing_external_authorization_rejected:
		missingAuth.status === 2 &&
		missingAuthResult?.status === "rejected" &&
		missingAuthResult?.dockerUsed === false &&
		missingAuthResult?.reasons?.some((r) => /external operator authorization/.test(r)),
};
const report = {
	schemaVersion: 1,
	generatedAt: new Date().toISOString(),
	entryPoint: "node dist/src/cli.js poda mission run",
	offlineRehearsal: true,
	credentialSource: "stdin_only_fictitious",
	realProviderCalls: result?.broker?.realProviderCalls ?? 0,
	buildIdentity,
	authorizationId: authorization.authorizationId,
	runId,
	missionFile,
	authorizationFile,
	result,
	reuseResult,
	missingAuthResult,
	secretLeaks,
	checks,
	passed: Object.values(checks).every(Boolean),
};
writeFileSync(join(outRoot, "b1-b6-offline-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
const lines = [
	`PODA B1-B6 offline acceptance: ${report.passed ? "PASS" : "FAIL"}`,
	...Object.entries(checks).map(([name, ok]) => `  ${ok ? "ok" : "FAIL"} ${name}`),
	`  report: ${join(outRoot, "b1-b6-offline-report.json")}`,
];
console.log(lines.join("\n"));
process.exit(report.passed ? 0 : 1);
