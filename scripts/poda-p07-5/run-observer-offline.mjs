#!/usr/bin/env node
/**
 * PODA v0.1 — integral offline observer rehearsal (no real provider, no auto-apply).
 *
 * Exercises the prepared observer contract end to end through the real CLI:
 * prepare with operator/authorization linkage + definitive hashes, fictitious
 * external authorization/activation, scripted broker upstream, real Pi in
 * Docker, staged build/test/acceptance, intermediate verification, defective
 * rejection, corrective turn from sanitized verified defects in the same
 * native session, early PASS finish, budget exhaustion, cancellation/cleanup.
 *
 * Candidate files are controlled fixtures written only into temporary mission
 * workspaces via scripted Pi tool calls. No observer implementation is added
 * to the repository and nothing is applied, committed or merged.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildIdentityAsExpected,
	collectPodaBuildIdentity,
} from "../../dist/src/poda/p07-5-build-identity.js";
import {
	buildPodaLiveActivationTemplate,
	PODA_LIVE_MINIMAL_POLICY,
} from "../../dist/src/poda/p07-5-live-readiness.js";
import { buildPodaLiveAuthorization } from "../../dist/src/poda/p07-5-live-authorization.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const cliEntry = join(repoRoot, "dist", "src", "cli.js");
const outRoot = resolve(
	process.argv.includes("--output")
		? process.argv[process.argv.indexOf("--output") + 1]
		: join(homedir(), "poda-runs", "p07-5", "observer-offline"),
);
mkdirSync(outRoot, { recursive: true });

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	return `{${Object.keys(value)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
		.join(",")}}`;
}

const buildIdentity = collectPodaBuildIdentity({ repoRoot });
if (buildIdentity.treeStatus !== "clean") {
	throw new Error(`offline observer rehearsal requires a clean worktree; got ${buildIdentity.treeStatus}`);
}
const expectedBuild = buildIdentityAsExpected(buildIdentity);
const approvedRevision = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const piPackageDir = "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";
const dependencySourceDir = join(repoRoot, "node_modules");
const operatorId = "operator-observer-offline";
const authorizationReference = "P07.5-OBSERVER-OFFLINE";

// Canonical registry is OS-authority state and must never be touched by offline rehearsal.
const canonicalRegistryPath = join(homedir(), ".idu", "poda", "live-authorization-registry.json");
const canonicalRegistryShaBefore = existsSync(canonicalRegistryPath)
	? sha256(readFileSync(canonicalRegistryPath))
	: null;
const repoStatusBefore = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" });

// 1) Run the real prepare CLI with operator/authorization linkage.
const preparedDir = join(outRoot, "prepared");
const prepare = spawnSync(
	process.execPath,
	[
		cliEntry,
		"poda", "mission", "prepare",
		"--approved-revision", approvedRevision,
		"--source", repoRoot,
		"--dependencies", dependencySourceDir,
		"--pi-package", piPackageDir,
		"--operator", operatorId,
		"--authorize", authorizationReference,
		"--output", preparedDir,
		"--json",
	],
	{ cwd: repoRoot, encoding: "utf8", timeout: 120_000, maxBuffer: 32 * 1024 * 1024 },
);
let preparePlan = null;
try { preparePlan = JSON.parse(prepare.stdout); } catch { preparePlan = null; }
const preparedPlanPath = join(preparedDir, "poda-first-selfdev-readonly-observer.plan.json");
const preparedMissionPath = join(preparedDir, "poda-first-selfdev-readonly-observer.mission.json");
const preparedActivationPath = join(preparedDir, "poda-first-selfdev-readonly-observer.activation-template.json");
const preparedSpec = JSON.parse(readFileSync(preparedMissionPath, "utf8"));
function observerReasoningProfileHasProbe002OffEvidence() {
	const profile = preparedSpec.executor?.reasoning;
	const verified = profile?.capabilities?.verified;
	const observed = verified?.endpointObservationEvidence;
	return (
		profile?.requested?.effort === "off" &&
		profile?.requested?.wireParameter?.field === "reasoning_effort" &&
		profile?.requested?.wireParameter?.value === "off" &&
		profile?.requested?.wireParameter?.status === "verified_supported" &&
		verified?.endpointReasoningEffortAcceptance === "supported" &&
		verified?.effectiveEffortObservability === "unknown" &&
		verified?.modelReasoning === "unknown" &&
		verified?.reasoningEffortParameter === "supported" &&
		verified?.supportedEfforts === null &&
		observed?.probeRunId === "poda-reasoning-write-probe-20261215-02" &&
		observed?.provider === "commandcode" &&
		observed?.harness === "pi" &&
		observed?.wireParameter?.field === "reasoning_effort" &&
		observed?.wireParameter?.value === "off" &&
		observed?.wireParameter?.acceptedHttp === true &&
		observed?.effectiveInternalEffort === "unknown" &&
		observed?.generalModelReasoningCapabilityDemonstrated === false &&
		observed?.otherEffortValuesTested === false &&
		observed?.otherProvidersTested === false &&
		observed?.preservedEvidenceManifestSha256 ===
			"08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c"
	);
}

// 2) Extract the controlled valid observer fixture from the acceptance test
// (same fixture used by the protected acceptance test; no repo implementation).
const acceptanceTestSource = readFileSync(
	join(repoRoot, "test", "poda-p07-5-observer-acceptance.test.ts"),
	"utf8",
);
const marker = "const VALID_OBSERVER = `";
const start = acceptanceTestSource.indexOf(marker) + marker.length;
const end = acceptanceTestSource.indexOf("\n`;", start);
if (start < marker.length || end < 0) throw new Error("could not extract controlled VALID_OBSERVER fixture");
const validObserverJs = new Function("return `" + acceptanceTestSource.slice(start, end) + "`")();
const validObserverTs = `// @ts-nocheck\n${validObserverJs
	.replace(/^'use strict';\n/, "")
	.replace(
		/module\.exports = \{([^}]+)\};\s*$/,
		"export { buildObserverView, applyJournalEvent, renderObserverTerminal, renderObserverHtml };",
	)}`;
const pad = (prefix, minBytes) => {
	let text = `// @ts-nocheck\n${prefix}\n`;
	while (Buffer.byteLength(`${text}// controlled offline fixture padding\n`, "utf8") < minBytes) {
		text += `// ${"fixture-accessory ".repeat(4)}${text.length}\n`;
	}
	return `${text}// controlled offline fixture padding\n`;
};
const fixtureFiles = {
	"src/poda/observer/index.ts": validObserverTs,
	"src/poda/observer/observer-model.ts": pad("export const observerModelFixture = true;", 700),
	"src/poda/observer/observer-render.ts": pad("export const observerRenderFixture = true;", 700),
	"src/poda/observer/observer-html.ts": pad("export const observerHtmlFixture = true;", 400),
	"test/poda-observer.test.ts": `// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import { buildObserverView } from "../src/poda/observer/index.js";
test("observer fixture smoke", () => {
  assert.equal(typeof buildObserverView, "function");
});
// ${"controlled offline fixture test padding ".repeat(12)}
`,
};
const defectiveStub = `// @ts-nocheck
export function buildObserverView() { return { schemaVersion: 1, incomplete: true }; }
export function applyJournalEvent(view) { return view; }
export function renderObserverTerminal() { return "incomplete"; }
export function renderObserverHtml() { return "incomplete"; }
// Deliberately incomplete attempt 1: missing model/render/html/test files and required surfaces.
`;
const r6Unit1Model = `// @ts-nocheck
export function known(value) { return { known: true, value }; }
export function unknown() { return { known: false, value: null }; }
export const observerHelperFixture = "${"helper-foundation ".repeat(20)}";
// __R6_HELPERS_END__
`;
const r6Unit2View = `export function buildObserverView(input) { return { schemaVersion: 1, input, appliedEventKeys: [] }; }
// __R6_HELPERS_END__
`;
const r6Unit3Event = `export function applyJournalEvent(view, event) { return view; }
// __R6_HELPERS_END__
`;
const r6RenderStub = pad("export function renderObserverTerminal(view) { return \"\"; }", 600);
const r6HtmlStub = pad("export function renderObserverHtml(view) { return \"\"; }", 600);
const r6TestStub = `// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import { buildObserverView, applyJournalEvent, renderObserverHtml } from "../src/poda/observer/index.js";
test("observer fixture behavior", () => {
  const view = buildObserverView({});
  assert.equal(typeof view, "object");
  assert.equal(typeof applyJournalEvent(view, { type: "tool_event", toolCallId: "call-1", toolName: "read", path: "README.md", isError: false }), "object");
  assert.equal(typeof renderObserverHtml(view), "string");
});
// ${"controlled offline fixture test padding ".repeat(12)}
`;

const now = Date.now();
const resetsAt = new Date(now + 4 * 86_400_000).toISOString();
function quotaFixture(remaining5h, remainingWeek) {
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
function gateFixture(capturedAt) {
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
const quotaSnapshots = Array.from({ length: 120 }, () => quotaFixture(80, 70));
const fixtureFile = join(outRoot, "offline-fixture.json");
writeFileSync(
	fixtureFile,
	`${JSON.stringify({
		quotaSnapshots,
		billingGates: quotaSnapshots.map((snapshot) => gateFixture(snapshot.capturedAt)),
	}, null, 2)}\n`,
	"utf8",
);

// These scenarios use partial or untyped fixtures to reach one economic boundary or one
// verdict, so they run without the unit checks and the preventive pause. Both are covered
// end to end by test/poda-p07-5-observer-missions.test.ts and poda-p07-5-adaptive-mission.test.ts.
function withoutUnitChecks(turns) {
	const plain = turns.map((turn) => ({
		...turn,
		partialCriteria: turn.partialCriteria?.map(({ moduleChecks: _checks, ...criterion }) => criterion),
	}));
	// Drops undefined keys: the authorization hash is computed from the same value the file holds.
	return JSON.parse(JSON.stringify(plain));
}

function buildScenarioSpec(name, options) {
	const missionId = `poda-observer-offline-${name}`;
	const spec = JSON.parse(JSON.stringify(preparedSpec));
	spec.missionContract.missionId = missionId;
	spec.missionContract.budget = {
		...spec.missionContract.budget,
		maxTurns: 4,
		maxGenerativeProcesses: 4,
		maxGrossTokens: 400_000,
		maxNewTokens: 80_000,
		maxWallClockMs: 300_000,
		maxNativeActivityEvents: 120,
		...options.budgetOverride,
	};
	spec.missionContract.deadline = {
		maxWallClockMs: spec.missionContract.budget.maxWallClockMs,
		deadlineAt: null,
	};
	spec.turns = withoutUnitChecks(options.turns);
	spec.preventivePause = null;
	spec.supervisedCycle = options.supervisedCycle ?? { enabled: true, maxAttempts: 4, maxFeedbackChars: 2000 };
	spec.upstream = {
		mode: "fake_script",
		script: options.script,
		cacheSimulated: true,
	};
	spec.verification.criteria.missionId = missionId;
	spec.workspace = { kind: "existing", sourceDir: preparedSpec.workspace.sourceDir };
	spec.cancelWhen = options.cancelWhen ?? null;
	spec.cancelAfterMs = null;
	spec.executor.maxWallClockMs = 120_000;
	return spec;
}

function runScenario(name, spec, expectStatus, extraAssertions) {
	const runId = `run-observer-offline-${name}-${randomBytes(4).toString("hex")}`;
	const credential = `FAKE_COMMANDCODE_CREDENTIAL_${randomBytes(8).toString("hex")}`;
	const scenarioDir = join(outRoot, name);
	mkdirSync(scenarioDir, { recursive: true });
	const missionFile = join(scenarioDir, `${name}.mission.json`);
	const missionBytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
	writeFileSync(missionFile, missionBytes);
	const rawSpecSha256 = sha256(missionBytes);
	const activation = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: null,
		runId,
		operatorId,
		authorizationReference,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel: "cc-offline-fake-observer",
		credentialFingerprintSha256: sha256(credential),
		build: expectedBuild,
		quotaSnapshot: quotaSnapshots[0],
		activationArtifactSha256: "a".repeat(64),
	});
	const authorization = buildPodaLiveAuthorization({
		spec,
		activation,
		rawSpecSha256,
		authorizationId: `auth-observer-${runId}`,
		runId,
		operatorId,
		authorizationReference,
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + 10 * 60_000).toISOString(),
		build: expectedBuild,
	});
	const authorizationFile = join(scenarioDir, `${name}.authorization.json`);
	writeFileSync(
		authorizationFile,
		`${JSON.stringify({ schemaVersion: 1, authorization, activation }, null, 2)}\n`,
		"utf8",
	);
	const registryFile = join(scenarioDir, `${name}.registry.json`);
	const missionRoot = join(scenarioDir, "missions");
	const cliRun = spawnSync(
		process.execPath,
		[
			cliEntry,
			"poda", "mission", "run",
			"--mission", missionFile,
			"--authorize", authorizationReference,
			"--operator", operatorId,
			"--authorization-file", authorizationFile,
			"--credential-stdin",
			"--offline-rehearsal",
			"--offline-fixture", fixtureFile,
			"--authorization-registry", registryFile,
			"--mission-root", missionRoot,
			"--json",
		],
		{
			cwd: repoRoot,
			encoding: "utf8",
			input: `${credential}\n`,
			timeout: 300_000,
			maxBuffer: 32 * 1024 * 1024,
		},
	);
	let result = null;
	try { result = JSON.parse(cliRun.stdout); } catch { result = null; }
	const checks = {
		cli_exit_expected: cliRun.status === (expectStatus === "completed" ? 0 : 1),
		status_expected: result?.status === expectStatus,
		no_real_provider_call:
			result?.broker?.realProviderCalls === 0 && result?.isolation?.externalInferenceCalls === 0,
		no_credential_leak: !`${cliRun.stdout}\n${cliRun.stderr}`.includes(credential),
		...(extraAssertions ? extraAssertions(result) : {}),
	};
	return { name, runId, credential, missionFile, authorizationFile, cliExit: cliRun.status, stderr: cliRun.stderr, result, checks };
}

const scenarios = {};

// Scenario A: defective rejection → corrective turn from verified evidence → PASS early finish.
{
	const spec = buildScenarioSpec("defective-corrective-pass", {
		turns: [{ prompt: preparedSpec.turns[0].prompt }],
		script: [
			{
				type: "tool_calls",
				toolCalls: [{ id: "call_write_stub", name: "write", arguments: { path: "src/poda/observer/index.ts", content: defectiveStub } }],
				usage: { input: 500, cached: 0, output: 60 },
			},
			{
				type: "message",
				text: "Attempt 1 wrote an incomplete stub; controller verification should reject it.",
				usage: { input: 80, cached: 0, output: 18 },
			},
			{
				type: "tool_calls",
				toolCalls: Object.entries(fixtureFiles).map(([path, content]) => ({
					id: `call_write_${path.replace(/[^a-z0-9]/gi, "_")}`,
					name: "write",
					arguments: { path, content },
				})),
				usage: { input: 700, cached: 0, output: 90 },
			},
			{
				type: "message",
				text: "Corrective attempt implemented the observer fixture from sanitized controller feedback.",
				usage: { input: 100, cached: 0, output: 22 },
			},
		],
	});
	scenarios.defectiveCorrectivePass = runScenario("defective-corrective-pass", spec, "completed", (result) => {
		const cycle = result?.supervisedCycle;
		const turns = result?.turns ?? [];
		const stageNames = result?.verification?.staging?.stages?.map((stage) => stage.name) ?? [];
		let brokerModelMaxTokens = null;
		try {
			brokerModelMaxTokens = result?.missionDir
				? JSON.parse(readFileSync(join(result.missionDir, "broker", "config.json"), "utf8")).modelMaxTokens
				: null;
		} catch {
			brokerModelMaxTokens = null;
		}
		return {
			output_limit_coherent:
				preparedSpec.executor?.maxOutputTokensPerRequest === 8192 &&
				result?.verification?.staging !== undefined &&
				(result?.containers ?? []).length > 0 &&
				(result?.containers ?? []).every((container) => container.maxOutputTokensPerRequest === 8192) &&
				turns.length > 0 &&
				turns.every((turn) => turn.maxOutputTokensPerRequest === 8192) &&
				brokerModelMaxTokens === 8192 &&
				(result?.broker?.requests ?? []).every(
					(request) => request.maxTokens?.requested === 8192 && request.maxTokens?.effective <= 8192,
				),
			reasoning_profile_and_wire_capture:
				observerReasoningProfileHasProbe002OffEvidence() &&
				(result?.broker?.requests ?? []).length > 0 &&
				(result?.broker?.requests ?? [])
					.filter((request) => request.status === "completed")
					.every(
						(request) =>
							request.reasoning?.requestedEffort === "off" &&
							request.reasoning?.parameterSent?.present === true &&
							request.reasoning?.parameterSent?.field === "reasoning_effort" &&
							request.reasoning?.parameterSent?.value === "off",
					) &&
				turns.every((turn) =>
					(turn.requestTelemetry ?? []).every(
						(record) =>
							record.reasoning?.parameterSent?.present === true &&
							record.reasoning?.parameterSent?.field === "reasoning_effort" &&
							record.reasoning?.parameterSent?.value === "off",
					),
				),
			verification_passed: result?.verification?.passed === true,
			intermediate_verification_recorded:
				cycle?.attempts?.length === 2 &&
				cycle.attempts[0].verificationExecuted === true &&
				cycle.attempts[0].verifiedPass === false &&
				cycle.attempts[0].defectsCount > 0 &&
				cycle.attempts[0].defectFeedback.length > 0 &&
				cycle.attempts[1].verificationExecuted === true &&
				cycle.attempts[1].verifiedPass === true,
			corrective_turn_from_evidence:
				cycle?.attempts?.[1]?.kind === "corrective" &&
				cycle?.correctionsGenerated === 1 &&
				(result?.missionDir
					? readFileSync(join(result.missionDir, "journal.jsonl"), "utf8").includes("corrective_turn_generated")
					: false),
			early_pass_finish:
				cycle?.earlyFinished === true &&
				cycle?.stopReason === "criteria_satisfied" &&
				turns.length === 2 &&
				(result?.containers?.length ?? 0) === 2,
			compatible_session_reuse:
				turns.length === 2 &&
				typeof turns[0].nativeSessionId === "string" &&
				turns[0].nativeSessionId === turns[1].nativeSessionId,
			staged_immutable_build:
				result?.verification?.staging?.staged === true &&
				/^[0-9a-f]{64}$/.test(result?.verification?.staging?.sourceManifestSha256 ?? "") &&
				/^[0-9a-f]{64}$/.test(result?.verification?.staging?.compiledManifestSha256 ?? "") &&
				(result?.verification?.staging?.compiledFileCount ?? 0) > 0 &&
				stageNames.includes("build") &&
				stageNames.includes("test") &&
				stageNames.includes("acceptance"),
			cleanup_effective:
				(result?.containers ?? []).every((container) => container.containerRemoved === true) &&
				result?.isolation?.leftoversFound === false &&
				result?.cleanup?.effective === true,
			no_auto_apply: result?.verification?.isolation?.evaluatorDidNotExecuteCandidateCode === true,
		};
	});
}

// Scenario D: two-turn boundary transition where the fresh-session unit must still read its
// bounded range after the checkpoint handoff, then resume incremental work without losing
// mandatory instructions. The fixture is intentionally partial so final acceptance fails; the
// economic boundary, checkpoint, fresh session and post-transition read are what this scenario checks.
{
	let r6BigModelTs = validObserverTs;
	while (Buffer.byteLength(r6BigModelTs, "utf8") < 17_500) {
		r6BigModelTs += "\n// untrusted checkpoint fixture padding for economic boundary geometry";
	}
	const spec = buildScenarioSpec("economic-fresh-read-resume", {
		turns: JSON.parse(JSON.stringify(preparedSpec.turns.slice(0, 2))),
		supervisedCycle: { enabled: true, maxAttempts: 2, maxFeedbackChars: 4000 },
		budgetOverride: {
			maxTurns: 2,
			maxGenerativeProcesses: 2,
			maxGrossTokens: 120_000,
			maxNewTokens: 47_800,
			maxWallClockMs: 180_000,
			maxNativeActivityEvents: 30,
		},
		script: [
			{
				type: "tool_calls",
				toolCalls: [
					{
						id: "call_fresh_u1_read",
						name: "read",
						arguments: { path: "src/poda/poda-observer-contract.ts", offset: 1, limit: 53 },
					},
				],
				usage: { input: 1456, cached: 0, output: 25 },
			},
			{
				type: "tool_calls",
				toolCalls: [
					{
						id: "call_fresh_u1_write",
						name: "write",
						arguments: { path: "src/poda/observer/observer-model.ts", content: r6BigModelTs },
					},
				],
				usage: { input: 6400, cached: 0, output: 4400 },
			},
			{
				type: "message",
				text: "Unit 1 recorded the partial helper/model checkpoint before boundary pressure.",
				usage: { input: 6800, cached: 0, output: 20 },
			},
			{
				type: "tool_calls",
				toolCalls: [
					{
						id: "call_fresh_u2_read",
						name: "read",
						arguments: { path: "src/poda/poda-observer-contract.ts", offset: 55, limit: 158 },
					},
				],
				usage: { input: 3300, cached: 0, output: 25 },
			},
			{
				type: "tool_calls",
				toolCalls: [
					{
						id: "call_fresh_u2_edit",
						name: "edit",
						arguments: {
							path: "src/poda/observer/observer-model.ts",
							oldText: "export { buildObserverView, applyJournalEvent, renderObserverTerminal, renderObserverHtml };",
							newText:
								"export { buildObserverView, applyJournalEvent, renderObserverTerminal, renderObserverHtml };\n// export function buildObserverView\n// export function applyJournalEvent",
						},
					},
				],
				usage: { input: 4900, cached: 0, output: 160 },
			},
			{
				type: "message",
				text: "Fresh session read the bounded range and resumed incremental work.",
				usage: { input: 5200, cached: 0, output: 20 },
			},
		],
	});
	scenarios.economicFreshReadResume = runScenario("economic-fresh-read-resume", spec, "failed", (result) => {
		const journalPath = result?.missionDir ? join(result.missionDir, "journal.jsonl") : null;
		const events = journalPath && existsSync(journalPath)
			? readFileSync(journalPath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
			: [];
		const turns = result?.turns ?? [];
		const decisions = result?.contextAdministration?.decisions ?? [];
		const reduceDecision = decisions[1] ?? null;
		const formula = reduceDecision?.economic?.request7Formula ?? null;
		const recomputed = formula
			? formula.maxNewTokens -
				formula.settledNewTokens -
				formula.reservedNewTokens -
				formula.inputCeilingTokens -
				formula.safetyMarginTokens
			: null;
		const checkpoints = result?.contextAdministration?.checkpoints ?? [];
		const cpDoc =
			checkpoints[0]?.file && existsSync(checkpoints[0].file)
				? JSON.parse(readFileSync(checkpoints[0].file, "utf8"))
				: null;
		const turn2Events = events.filter((event) => event.type === "tool_event" && event.data?.turn === 2);
		return {
			first_dispatch_continue_and_existing_session:
				decisions[0]?.action === "continue_session" &&
				turns.length === 2 &&
				turns[0]?.nativeSessionId &&
				turns[0]?.nativeSessionId !== turns[1]?.nativeSessionId,
			organic_reduce_context_boundary:
				reduceDecision?.action === "reduce_context" &&
				reduceDecision?.technical?.technicalVersusEconomic === "technically_available_economically_inadmissible" &&
				reduceDecision?.economic?.admissible === false &&
				reduceDecision?.reducedContext?.accepted === true &&
				reduceDecision?.reducedContext?.admission?.admissible === true &&
				formula !== null &&
				recomputed === formula.result &&
				reduceDecision?.economic?.admissibleOutputNew === formula.result,
			checkpoint_progress_and_mandatory_instructions:
				checkpoints.length === 1 &&
				checkpoints[0]?.controllerOwnedWrite === true &&
				checkpoints[0]?.handoffCoverageComplete === true &&
				checkpoints[0]?.mandatoryInstructionsRetainedInHandoff === true &&
				Boolean(cpDoc?.renderedContext?.includes("authorized paths: src/poda/observer/**")) &&
				Boolean(cpDoc?.renderedContext?.includes("observer remains passive and read-only")) &&
				Boolean(cpDoc?.fileStates?.some((entry) => entry.path === "src/poda/observer/observer-model.ts")),
			fresh_prompt_keeps_read_directive:
				preparedSpec.turns[1]?.prompt?.includes(
					"after a fresh-session checkpoint transition no prior read content is held, so read every listed range",
				) === true,
			fresh_read_then_resumed_edit:
				turn2Events.some(
					(event) =>
						event.data?.toolName === "read" &&
						event.data?.path === "src/poda/poda-observer-contract.ts" &&
						event.data?.isError === false,
				) &&
				turn2Events.some(
					(event) =>
						event.data?.toolName === "edit" &&
						event.data?.path === "src/poda/observer/observer-model.ts" &&
						event.data?.isError === false,
				),
			unit2_partial_criteria_passed:
				(turns[1]?.partialCriteria ?? []).some(
					(criterion) => criterion.criterionId === "unit-2-buildObserverView" && criterion.passed === true,
				),
			cleanup_effective:
				(result?.containers ?? []).every((container) => container.containerRemoved === true) &&
				result?.isolation?.leftoversFound === false &&
				result?.cleanup?.effective === true,
		};
	});
}

// Scenario E: both continuing and a fresh reduced context are inadmissible -> controlled stop.
{
	const spec = buildScenarioSpec("economic-controlled-stop", {
		turns: JSON.parse(JSON.stringify(preparedSpec.turns.slice(0, 2))),
		supervisedCycle: { enabled: true, maxAttempts: 2, maxFeedbackChars: 4000 },
		budgetOverride: {
			maxTurns: 2,
			maxGenerativeProcesses: 2,
			maxGrossTokens: 30_000,
			maxNewTokens: 12_000,
			maxWallClockMs: 120_000,
			maxNativeActivityEvents: 20,
		},
		script: [
			{
				type: "tool_calls",
				toolCalls: [
					{
						id: "call_stop_unit1_write",
						name: "write",
						arguments: { path: "src/poda/observer/observer-model.ts", content: r6Unit1Model },
					},
				],
				usage: { input: 2000, cached: 0, output: 60 },
			},
			{
				type: "message",
				text: "Unit 1 helper foundation recorded; next dispatch should be stopped if no viable context.",
				usage: { input: 2000, cached: 0, output: 20 },
			},
		],
	});
	scenarios.economicControlledStop = runScenario("economic-controlled-stop", spec, "failed", (result) => {
		const decisions = result?.contextAdministration?.decisions ?? [];
		const stopDecision = decisions[1] ?? null;
		return {
			first_dispatch_continue:
				decisions[0]?.action === "continue_session" && decisions[0]?.economic?.admissible === true,
			controlled_stop_decision:
				stopDecision?.action === "stop" &&
				stopDecision?.reducedContext?.provided === true &&
				stopDecision?.reducedContext?.accepted === false &&
				stopDecision?.reducedContext?.admission?.admissible === false &&
				result?.supervisedCycle?.stopReason === "context_administration_stop" &&
				result?.reasons?.some((reason) => String(reason).startsWith("context administration:")) === true,
			no_second_dispatch_or_unchanged_repeat:
				(result?.turns?.length ?? 0) === 1 &&
				(result?.containers?.length ?? 0) === 1 &&
				(result?.broker?.requests?.length ?? 0) <= 2,
			progress_preserved_in_workspace:
				result?.missionDir
					? existsSync(join(result.missionDir, "workspace", "src", "poda", "observer", "observer-model.ts"))
					: false,
			cleanup_effective:
				(result?.containers ?? []).every((container) => container.containerRemoved === true) &&
				result?.isolation?.leftoversFound === false &&
				result?.cleanup?.effective === true,
		};
	});
}

// Scenario B: budget exhaustion blocks the next turn before it is launched.
{
	const spec = buildScenarioSpec("budget-exhaustion", {
		turns: [{ prompt: preparedSpec.turns[0].prompt }, { prompt: preparedSpec.turns[1].prompt }],
		budgetOverride: { maxTurns: 3, maxGenerativeProcesses: 3, maxNativeActivityEvents: 3 },
		script: [
			{
				type: "tool_calls",
				toolCalls: [{ id: "call_write_stub_budget", name: "write", arguments: { path: "src/poda/observer/index.ts", content: defectiveStub } }],
				usage: { input: 500, cached: 0, output: 60 },
			},
			{
				type: "message",
				text: "Attempt 1 consumes the entire native activity budget.",
				usage: { input: 80, cached: 0, output: 18 },
			},
			{ type: "message", text: "This turn must never be launched.", usage: { input: 10, cached: 0, output: 5 } },
		],
	});
	scenarios.budgetExhaustion = runScenario("budget-exhaustion", spec, "failed", (result) => ({
		budget_guard_blocked_next_turn:
			result?.reasons?.some((reason) => /block\.maxNativeActivityEvents reached/.test(reason)) === true &&
			result?.supervisedCycle?.stopReason === "budget_or_limit_guard" &&
			result?.turns?.length === 1 &&
			(result?.ledger?.usage?.nativeActivityEvents ?? 0) >= 3,
		cleanup_effective:
			(result?.containers ?? []).every((container) => container.containerRemoved === true) &&
			result?.isolation?.leftoversFound === false &&
			result?.cleanup?.effective === true,
	}));
}

// Scenario C: operator cancellation interrupts the stream, revokes token and cleans up.
{
	const spec = buildScenarioSpec("cancellation-cleanup", {
		turns: [{ prompt: preparedSpec.turns[0].prompt }],
		cancelWhen: { when: "broker_active" },
		script: [
			{
				type: "message",
				text: "x".repeat(80_000),
				usage: { input: 120, cached: 0, output: 20_000 },
			},
		],
	});
	scenarios.cancellationCleanup = runScenario("cancellation-cleanup", spec, "cancelled", (result) => ({
		cancelled_reason: result?.reasons?.some((reason) => /mission cancelled: operator_cancel/.test(reason)) === true,
		conservative_partial_accounting:
			result?.broker?.requests?.some(
				(record) =>
					record.status === "cancelled" &&
					record.settlement === "conservative_reservation_charge",
			) === true && (result?.ledger?.usage?.grossTokens ?? 0) > 0,
		token_revoked: result?.broker?.tokenRevocationEvidence?.status === 401,
		cleanup_effective:
			(result?.containers ?? []).every((container) => container.containerRemoved === true) &&
			result?.isolation?.leftoversFound === false &&
			result?.cleanup?.effective === true,
	}));
}

// Secret scan across all generated files.
const secretLeaks = [];
function scan(dir) {
	if (!existsSync(dir)) return;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const abs = join(dir, entry.name);
		if (entry.isDirectory()) scan(abs);
		else if (entry.isFile()) {
			try {
				const text = readFileSync(abs, "utf8");
				for (const scenario of Object.values(scenarios)) {
					if (text.includes(scenario.credential)) secretLeaks.push(abs);
				}
			} catch { /* ignore binary */ }
		}
	}
}
scan(outRoot);

const canonicalRegistryShaAfter = existsSync(canonicalRegistryPath)
	? sha256(readFileSync(canonicalRegistryPath))
	: null;
const repoStatusAfter = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" });

const prepareChecks = {
	prepare_exit_0: prepare.status === 0,
	prepare_plan_linked:
		preparePlan?.status === "prepared_inactive_ready_for_activation" &&
		preparePlan?.operatorLinked === true &&
		preparePlan?.operatorId === operatorId &&
		preparePlan?.authorizationReference === authorizationReference,
	prepare_policy_distinct:
		preparePlan?.policy?.policyVersion === "poda-observer-readonly/v1" &&
		preparePlan?.policy?.policyVersion !== PODA_LIVE_MINIMAL_POLICY.policyVersion &&
		preparePlan?.policy?.observerIsReadOnly === true &&
		preparePlan?.policy?.observerConsumesInference === false,
	prepare_output_limit_8192:
		preparedSpec.executor?.maxOutputTokensPerRequest === 8192 &&
		preparePlan?.outputLimit?.maxOutputTokensPerRequest === 8192 &&
		preparePlan?.outputLimit?.scope === "per_request_policy_ceiling_not_a_verified_model_capability",
	prepare_reasoning_profile_work_units:
		observerReasoningProfileHasProbe002OffEvidence() &&
		preparedSpec.turns?.length === 7 &&
		preparePlan?.workUnitPlan?.plannedTurns === 7 &&
		preparePlan?.workUnitPlan?.maxAttempts === 8 &&
		preparedSpec.turns.every((turn) => turn.partialCriteria?.[0]?.moduleChecks?.length > 0) &&
		preparedSpec.preventivePause?.enabled === true &&
		preparedSpec.preventivePause?.mission?.bodyWatermarkBytes === 32768 &&
		preparedSpec.contextAdministration?.enabled === true,
	prepare_definitive_hashes:
		preparePlan?.missionSpecSha256 === sha256(readFileSync(preparedMissionPath)) &&
		preparePlan?.activationTemplateSha256 === sha256(readFileSync(preparedActivationPath)) &&
		preparedSpec.authorization.operatorId === operatorId &&
		preparedSpec.authorization.authorizationReference === authorizationReference,
	prepare_activation_template_linked:
		existsSync(preparedActivationPath) &&
		JSON.parse(readFileSync(preparedActivationPath, "utf8")).operatorId === operatorId &&
		JSON.parse(readFileSync(preparedActivationPath, "utf8")).policySha256 === sha256(Buffer.from(canonicalJson(preparePlan?.policy ? preparedSpec.upstream.policy : null))),
	prepare_submit_command_complete:
		typeof preparePlan?.submitCommand === "string" &&
		preparePlan.submitCommand.includes("--authorization-file") &&
		preparePlan.submitCommand.includes("--credential-stdin") &&
		preparePlan.submitCommand.includes("--follow"),
};

const checks = {
	...prepareChecks,
	scenario_defective_corrective_pass: Object.values(scenarios.defectiveCorrectivePass.checks).every(Boolean),
	scenario_economic_fresh_read_resume: Object.values(scenarios.economicFreshReadResume.checks).every(Boolean),
	scenario_economic_controlled_stop: Object.values(scenarios.economicControlledStop.checks).every(Boolean),
	scenario_budget_exhaustion: Object.values(scenarios.budgetExhaustion.checks).every(Boolean),
	scenario_cancellation_cleanup: Object.values(scenarios.cancellationCleanup.checks).every(Boolean),
	no_secret_leaks: secretLeaks.length === 0,
	canonical_authority_registry_untouched: canonicalRegistryShaBefore === canonicalRegistryShaAfter,
	no_repo_mutation_or_auto_apply: repoStatusBefore === repoStatusAfter,
	no_observer_implementation_added_to_repo: !existsSync(join(repoRoot, "src", "poda", "observer")),
};

const report = {
	schemaVersion: 1,
	generatedAt: new Date().toISOString(),
	entryPoint: "node dist/src/cli.js poda mission prepare && poda mission run --offline-rehearsal",
	offlineRehearsal: true,
	realProviderCalls: 0,
	buildIdentity,
	approvedRevision,
	preparePlan,
	scenarios,
	secretLeaks,
	canonicalAuthorityRegistryUntouched: canonicalRegistryShaBefore === canonicalRegistryShaAfter,
	checks,
	passed: Object.values(checks).every(Boolean),
};
writeFileSync(join(outRoot, "observer-offline-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(`PODA observer offline rehearsal: ${report.passed ? "PASS" : "FAIL"}`);
for (const [name, ok] of Object.entries(checks)) console.log(`  ${ok ? "ok" : "FAIL"} ${name}`);
for (const scenario of Object.values(scenarios)) {
	for (const [name, ok] of Object.entries(scenario.checks)) {
		if (!ok) console.log(`  FAIL ${scenario.name}.${name}`);
	}
}
console.log(`  report: ${join(outRoot, "observer-offline-report.json")}`);
process.exit(report.passed ? 0 : 1);
