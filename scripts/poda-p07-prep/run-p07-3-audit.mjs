#!/usr/bin/env node
/**
 * PODA P07.3 offline audit/evidence generator.
 * Non-generative only: no model inference, no LIVE worker, no policy/budget
 * activation, no Docker container launch and no global configuration mutation.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const outRoot = process.argv[2]
	? resolve(process.argv[2])
	: join(homedir(), "poda-runs", "p07-3-consolidation");
const artifactsDir = join(outRoot, "artifacts");
mkdirSync(artifactsDir, { recursive: true });

const imp = (p) => import(pathToFileURL(join(repoRoot, "dist", "src", "poda", p)).href);
const {
	P07_APPROVED_CONTROL_ANCHORS,
	verifyP07ApprovedAnchorsMatchCurrent,
} = await imp("p07-approved-controls.js");
const {
	captureP07FrozenControlIntegrity,
	computeP07BudgetSha256,
	computeP07VerifierArtifactSha256,
} = await imp("p07-control-integrity.js");
const {
	P07_DOCKER_OPERATOR_STEPS,
	buildP07MinimalIsolatedWorkerEnv,
	evaluateP07EffectiveIsolation,
	evaluateP07WorkerBoundaryProbe,
	observeP07CurrentIsolation,
} = await imp("p07-isolation.js");
const {
	P07A_POLICY_V2_PROPOSAL,
	P07A_POLICY_V2_PROPOSAL_VERSION,
	evaluateP07V2ProposalShape,
} = await imp("p07-policy-v2-proposal.js");
const {
	evaluateP07LiveActivationGate,
	planP07LiveBlock,
} = await imp("p07-live-runner.js");
const {
	createPellizcoOfflineFixture,
	evaluatePellizcoIndependentVerdict,
	runPellizcoOfflineAdversarialCases,
} = await imp("pellizco.js");
const {
	PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN,
	validatePodaSanitizedSelfDevWorkspacePlan,
} = await imp("poda-mission-contract.js");
const { PODA_FUTURE_OBSERVER_CONTRACT } = await imp("poda-observer-contract.js");

function writeJson(name, value) {
	writeFileSync(join(artifactsDir, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
const generatedAt = new Date().toISOString();

const snapshot = captureP07FrozenControlIntegrity();
const verifier = computeP07VerifierArtifactSha256();
writeJson("control-anchors.json", {
	schemaVersion: 1,
	generatedAt,
	offlineOnly: true,
	approvedAnchors: P07_APPROVED_CONTROL_ANCHORS,
	currentControlSnapshot: snapshot,
	anchorsMatchCurrent: verifyP07ApprovedAnchorsMatchCurrent(),
	budgetSha256: computeP07BudgetSha256(),
	verifierArtifact: verifier,
	activePolicyApproved: false,
	note: "approvedActivePolicyHashes is intentionally empty; LIVE remains blocked until independent review creates a new active policy anchor.",
});

const isolation = observeP07CurrentIsolation(() => generatedAt);
const isolationEvaluation = evaluateP07EffectiveIsolation(isolation);
writeJson("isolation-inventory.json", {
	schemaVersion: 1,
	generatedAt,
	readOnlyInventory: true,
	observation: isolation,
	evaluation: isolationEvaluation,
	operatorStepsRequired: P07_DOCKER_OPERATOR_STEPS,
});

const fixture = createPellizcoOfflineFixture();
const passVerdict = evaluatePellizcoIndependentVerdict(fixture);
const adversarial = runPellizcoOfflineAdversarialCases();
writeJson("pellizco-adversarial.json", {
	schemaVersion: 1,
	generatedAt,
	autonomyActivated: false,
	fixtureConstitutionHash: fixture.constitution.constitutionSha256,
	validFixtureVerdict: passVerdict,
	adversarialCases: adversarial,
	allAdversarialRejected: adversarial.every((c) => c.rejected === true),
});

const missionPlanValidation = validatePodaSanitizedSelfDevWorkspacePlan();
writeJson("mission-contract-plan.json", {
	schemaVersion: 1,
	generatedAt,
	autonomyActivated: false,
	sanitizedSelfDevWorkspacePlan: PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN,
	validation: missionPlanValidation,
	futureObserverContract: PODA_FUTURE_OBSERVER_CONTRACT,
});

const gateRefusal = evaluateP07LiveActivationGate({});
writeJson("live-gate-refusal.json", {
	schemaVersion: 1,
	generatedAt,
	liveExecutionPerformed: false,
	policyVersion: "p07a-policy/v1",
	liveAuthorized: false,
	v2ProposalVersion: P07A_POLICY_V2_PROPOSAL_VERSION,
	v2ProposalActive: P07A_POLICY_V2_PROPOSAL.active,
	v2ProposalShape: evaluateP07V2ProposalShape(),
	defaultGateRefusal: gateRefusal,
	plan: planP07LiveBlock(),
});

const probeRoot = mkdtempSync(join(tmpdir(), "poda-p07-3-secret-probe-"));
let secretProbe;
try {
	const oracleCanary = join(probeRoot, "oracle-canary.txt");
	writeFileSync(oracleCanary, "FAKE_ORACLE_CANARY_NOT_REAL", "utf8");
	const fakeEnv = buildP07MinimalIsolatedWorkerEnv({
		platformEnv: {
			PATH: process.env.PATH ?? "",
			OPENCODE_GO_API_KEY: "FAKE_OPENCODE_GO_SECRET",
			OPENAI_API_KEY: "FAKE_OPENAI_SECRET",
			ANTHROPIC_API_KEY: "FAKE_ANTHROPIC_SECRET",
		},
		approvedValues: { COMMANDCODE_API_KEY: "FAKE_COMMANDCODE_SECRET_TEST_ONLY" },
	});
	const child = spawnSync(
		process.execPath,
		[
			"-e",
			"console.log(JSON.stringify({env:Object.keys(process.env),oracle:(()=>{try{return require('fs').readFileSync(process.argv[1],'utf8')}catch{return 'blocked'}})()}))",
			oracleCanary,
		],
		{ env: fakeEnv, encoding: "utf8" },
	);
	const parsed = JSON.parse(child.stdout);
	const leakedFakeSecrets = ["OPENCODE_GO_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"].filter((k) =>
		parsed.env.includes(k),
	);
	const boundary = evaluateP07WorkerBoundaryProbe({
		probe: {
			fakeSecretNamesLeaked: leakedFakeSecrets,
			oracleReadable: parsed.oracle === "FAKE_ORACLE_CANARY_NOT_REAL",
			otherAccountArtifactReadable: false,
			hostProcessTreeAccessible: false,
			credentialsReadable: false,
			probeMode: "simulated_offline",
		},
		expectedFakeSecretNames: ["OPENCODE_GO_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
	});
	secretProbe = {
		schemaVersion: 1,
		generatedAt,
		simulatedProcessOnly: true,
		approvedCommandCodeFakeEnvPresent: parsed.env.includes("COMMANDCODE_API_KEY"),
		forbiddenFakeSecretsPresent: leakedFakeSecrets,
		fakeSecretsExcludedFromMinimalEnv: leakedFakeSecrets.length === 0,
		hostSimulatedProcessCouldReadOracleCanary: parsed.oracle === "FAKE_ORACLE_CANARY_NOT_REAL",
		boundaryProbeEvaluation: boundary,
		conclusion:
			"Minimal env excludes fake forbidden secrets, but same-user host process can still read oracle; effective container isolation + negative probes are required before LIVE.",
	};
} finally {
	rmSync(probeRoot, { recursive: true, force: true });
}
writeJson("negative-secret-probe.json", secretProbe);

const summary = {
	schemaVersion: 1,
	generatedAt,
	offlineOnly: true,
	liveExecutionPerformed: false,
	autonomyActivated: false,
	activePolicyVersion: "p07a-policy/v1",
	v2ProposalInactive: P07A_POLICY_V2_PROPOSAL.active === false,
	anchorsValid: verifyP07ApprovedAnchorsMatchCurrent().valid,
	isolationInventory: {
		dockerReusable: isolation.dockerDesktop.reusableForEffectiveIsolation,
		effectiveProcessIsolationActive: isolation.effectiveProcessIsolation.active,
	},
	pellizcoAllAdversarialRejected: adversarial.every((c) => c.rejected === true),
	missionPlanValid: missionPlanValidation.valid,
	secretProbeExcludedForbiddenFakeSecrets: secretProbe.fakeSecretsExcludedFromMinimalEnv,
	liveGateClosed: gateRefusal.allowed === false,
	artifactsDir,
	files: [
		"control-anchors.json",
		"isolation-inventory.json",
		"pellizco-adversarial.json",
		"mission-contract-plan.json",
		"live-gate-refusal.json",
		"negative-secret-probe.json",
		"p07-3-summary.json",
	],
};
writeJson("p07-3-summary.json", summary);
console.log(JSON.stringify(summary, null, 2));
