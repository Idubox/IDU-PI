#!/usr/bin/env node
/**
 * PODA P07.2 non-generative LIVE-preparation audit.
 *
 * Performs only:
 * - official CommandCode catalog GET /provider/v1/models (no inference),
 * - read-only local CLI/catalog metadata inspection,
 * - offline skill content/exposure audit + Pi v1.10.0 loader probe,
 * - pure LIVE gate refusal/plan evaluation (never executes runP07LiveBlock with an active policy).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const outRoot = process.argv[2] ? resolve(process.argv[2]) : join(homedir(), "poda-runs", "p07-a-live-prep");
const artifactsDir = join(outRoot, "artifacts");
mkdirSync(artifactsDir, { recursive: true });

const { collectP07CommandCodeCatalogEvidence } = await import(
	pathToFileURL(join(repoRoot, "dist", "src", "poda", "p07-service-identity.js")).href
);
const { P07_ASSISTANCE_SKILL_CONTENT, P07_ASSISTANCE_SKILL_SHA256, P07_FROZEN_PROFILE_MANIFESTS, compileP07InspectionCapsule } = await import(
	pathToFileURL(join(repoRoot, "dist", "src", "poda", "p07-ablation.js")).href
);
const { applyPiCompiledBackpackSkillArgs, describePiSkillLaunchExposure } = await import(
	pathToFileURL(join(repoRoot, "dist", "src", "poda", "real-executor.js")).href
);
const { auditP07AssistanceSkillContent, auditP07SkillMaterializationExposure, P07_PI_SKILL_DISCOVERY_MECHANISM } = await import(
	pathToFileURL(join(repoRoot, "dist", "src", "poda", "p07-skill-audit.js")).href
);
const { P07A_POLICY_V2_PROPOSAL, P07A_POLICY_V2_PROPOSAL_VERSION, evaluateP07V2ProposalShape } = await import(
	pathToFileURL(join(repoRoot, "dist", "src", "poda", "p07-policy-v2-proposal.js")).href
);
const { evaluateP07LiveActivationGate, planP07LiveBlock } = await import(
	pathToFileURL(join(repoRoot, "dist", "src", "poda", "p07-live-runner.js")).href
);
const { P07_A_POLICY, P07_MODEL_REVISION_OBSERVATION, P07_OPTIONAL_SKILL_ID } = await import(
	pathToFileURL(join(repoRoot, "dist", "src", "poda", "p07-policy.js")).href
);

function writeJson(name, value) {
	writeFileSync(join(artifactsDir, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

const observedAt = new Date().toISOString();

// 1) Official catalog GET (non-generative).
const catalog = await collectP07CommandCodeCatalogEvidence({ nowFn: () => observedAt });

// 2) Local official CommandCode CLI/catalog metadata (read-only; no credentials).
let cliVersion = null;
try {
	const pkgPath = join(process.env.APPDATA ?? "", "npm", "node_modules", "command-code", "package.json");
	if (existsSync(pkgPath)) cliVersion = JSON.parse(readFileSync(pkgPath, "utf8")).version ?? null;
} catch {}
// Note: do NOT invoke `commandcode --version` here; that CLI can self-update on startup.
let localCatalogCache = null;
try {
	const cacheDir = join(homedir(), ".commandcode", "cache", "model-catalog", "v1");
	if (existsSync(cacheDir)) {
		const f = readdirSync(cacheDir).filter((x) => x.endsWith(".json")).sort().at(-1);
		if (f) {
			const raw = JSON.parse(readFileSync(join(cacheDir, f), "utf8"));
			const hit = (raw?.body?.data ?? []).find((x) => x?.id === "deepseek/deepseek-v4.1-flash") ?? null;
			localCatalogCache = {
				file: f,
				fetchedAt: typeof raw.fetchedAt === "number" ? new Date(raw.fetchedAt).toISOString() : null,
				renderedAt: typeof raw.renderedAt === "number" ? new Date(raw.renderedAt).toISOString() : null,
				modelEntry: hit,
				hasRevisionField:
					hit && typeof hit === "object"
						? Object.keys(hit).some((k) => /revision|version|checkpoint|snapshot/i.test(k))
						: false,
			};
		}
	}
} catch {}

const identityEvidence = {
	schemaVersion: 1,
	auditedAt: observedAt,
	nonGenerativeOnly: true,
	noModelInferencePerformed: true,
	noModelSelfIdentificationQuestion: true,
	officialCatalogGet: catalog,
	commandCodeCli: {
		versionFromPackageJson: cliVersion,
		versionFromCliCheckSkippedReason:
			"commandcode --version can self-update the global CLI on startup; P07.2 uses read-only package/catalog metadata instead.",
		observedCliAutoUpdateDuringAudit: "1.96.1 -> 1.96.2 via commandcode --version before the script was hardened; config.json not edited by P07.2 tooling",
		listModelsObservedDefault:
			"deepseek/deepseek-v4.1-flash  V4.1 hybrid-attention reasoning with vision (default)",
		officialProviderDocsUrl: "https://commandcode.ai/docs/provider",
		officialModelsDocsUrl: "https://commandcode.ai/docs/reference/cli/models",
		officialChangelogUrl: "https://commandcode.ai/changelog",
		modelProfileUrl: "https://commandcode.ai/models/deepseek-v4-1-flash",
	},
	localOfficialCatalogCache: localCatalogCache,
	publicAnnouncement: {
		url: "https://api-docs.deepseek.com/updates/",
		date: "2026-12-14",
		label: "DeepSeek-V4.1-Flash-1214",
		statement:
			"DeepSeek V4.1 Flash updated to V4.1-Flash-1214 on DeepSeek Web, App & API; API calls remain deepseek-flash alias; pricing unchanged.",
		scope: "DeepSeek official API channels, not CommandCode-specific proof",
		commandCodeSpecificAnnouncementObserved: false,
		proofOfCommandCodeEffectiveRevision: false,
	},
	requestSpecificRevision: {
		documented: false,
		evidence:
			"CommandCode Provider API documents model list/chat/responses/messages but no revision/checkpoint selector or revision-suffixed DeepSeek alias; catalog entry has no revision fields and aliases=[].",
		observableResponseMetadata:
			"Pi native assistant messages record provider, model (requested), responseModel only when provider chunk.model differs from requested model, responseId (chunk.id), usage, stopReason and timestamp. Absence of responseModel is not proof of revision.",
	},
	conclusion: {
		commandCodeEffectiveRevision: "unknown",
		canPinRevision: false,
		doNotDeclarePinned: true,
		announcementNotEffectiveRevisionProof: true,
		requiresV2ServiceWindowProposalIfLiveExplorationPursued: true,
	},
};
writeJson("model-identity-evidence.json", identityEvidence);

// 3) Skill content + materialization/launch exposure audit.
const contentAudit = auditP07AssistanceSkillContent();
const inspectionRoot = join(outRoot, "inspection");
rmSync(inspectionRoot, { recursive: true, force: true });
const exposureAudits = {};
for (const profileId of ["I0", "I1"]) {
	const inspect = await compileP07InspectionCapsule({
		taskId: "p07-task-a",
		profileId,
		workRoot: join(inspectionRoot, profileId),
	});
	try {
		const baseArgs = ["--mode", "json", "--no-skills", "-p", "prompt"];
		const skillFiles = inspect.compiled.materializedFiles.skillFiles;
		const args = applyPiCompiledBackpackSkillArgs(baseArgs, skillFiles);
		const launchExposure = describePiSkillLaunchExposure({
			args,
			compiledSkillFiles: skillFiles,
			exposureEnabled: true,
		});
		const audit = auditP07SkillMaterializationExposure({
			profileId,
			launchExposure,
			settingsSkillsCount: profileId === "I1" ? 1 : 0,
			deliveredOptionalCapabilityIds:
				profileId === "I1" ? [P07_OPTIONAL_SKILL_ID] : [],
		});
		exposureAudits[profileId] = {
			compiledSkillFiles: skillFiles.length,
			deliveryMatches: inspect.verification.matches,
			deliveryReasons: inspect.verification.reasons,
			launchExposure,
			audit,
		};
	} finally {
		inspect.cleanup();
	}
}

// 4) Real Pi v1.10.0 loader probe (no inference).
let piLoaderProbe = { skipped: true, reason: "Pi package not found in this environment" };
const piCandidates = [
	process.env.PI_PACKAGE_DIR,
	join(process.env.APPDATA ?? "", "npm", "node_modules", "@earendil-works", "pi-coding-agent"),
].filter((x) => typeof x === "string" && x.length > 0);
const piPkg = piCandidates.find((c) => existsSync(join(c, "dist", "core", "resource-loader.js")));
if (piPkg) {
	try {
		const probeRoot = join(outRoot, "inspection", "pi-loader-probe");
		const agentDir = join(probeRoot, "agent");
		const cwd = join(probeRoot, "ws");
		const skillDir = join(agentDir, "skills", "p07-checked-workflow");
		mkdirSync(skillDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const skillFile = join(skillDir, "SKILL.md");
		writeFileSync(skillFile, P07_ASSISTANCE_SKILL_CONTENT, "utf8");
		const mod = await import(pathToFileURL(join(piPkg, "dist", "core", "resource-loader.js")).href);
		const loader = new mod.DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalSkillPaths: [skillFile],
		});
		await loader.reload();
		const loaded = loader.getSkills();
		piLoaderProbe = {
			skipped: false,
			piPackagePathSource: piPkg === process.env.PI_PACKAGE_DIR ? "PI_PACKAGE_DIR" : "global-npm-node-modules",
			noSkillsFlagModeled: true,
			explicitSkillPaths: [skillFile],
			loadedSkillCount: loaded.skills.length,
			loadedNames: loaded.skills.map((s) => s.name),
			loadedFilePaths: loaded.skills.map((s) => s.filePath),
			diagnostics: loaded.diagnostics,
			passes:
				loaded.skills.length === 1 &&
				loaded.skills[0]?.name === "p07-checked-workflow" &&
				loaded.diagnostics.length === 0,
		};
	} catch (err) {
		piLoaderProbe = { skipped: false, passes: false, error: err instanceof Error ? err.message : String(err) };
	}
}
const skillAudit = {
	schemaVersion: 1,
	auditedAt: observedAt,
	skillId: P07_OPTIONAL_SKILL_ID,
	contentSha256: P07_ASSISTANCE_SKILL_SHA256,
	content: contentAudit,
	mechanism: P07_PI_SKILL_DISCOVERY_MECHANISM,
	profileManifestFingerprints: {
		I0: P07_FROZEN_PROFILE_MANIFESTS.I0.manifestFingerprintSha256,
		I1: P07_FROZEN_PROFILE_MANIFESTS.I1.manifestFingerprintSha256,
	},
	exposureAudits,
	piLoaderProbe,
	conclusion: {
		contentValidForPiYaml: contentAudit.frontmatterParseSafe,
		noTaskSpecificSolutions: contentAudit.forbiddenSpecificMatches.length === 0,
		noHiddenVerifierInfo: contentAudit.verifierLeakMatches.length === 0,
		noPromptContradictions: contentAudit.conflictingInstructionMatches.length === 0,
		materializedExclusivelyInI1: exposureAudits.I1?.audit?.passed === true && exposureAudits.I0?.audit?.residualInI0 === false,
		exposedExplicitlyWithoutAutoDiscovery: exposureAudits.I1?.launchExposure?.noSkillsFlagPresent === true && exposureAudits.I1?.launchExposure?.explicitSkillFiles?.length === 1,
		consultationNotForced: true,
		lifecycleDistinction: "materialized -> exposed -> consulted (observable tool call) -> applied (not inferred) -> benefit observed (paired verification only)",
	},
};
writeJson("skill-exposure-audit.json", skillAudit);

// 5) LIVE gate refusal + operational plan (no active policy, no execution).
const v1Refusal = evaluateP07LiveActivationGate({});
const proposalShape = evaluateP07V2ProposalShape();
const livePrepGate = {
	schemaVersion: 1,
	auditedAt: observedAt,
	liveExecutionPerformed: false,
	noGenerativeInferencePerformed: true,
	activePolicyVersion: P07_A_POLICY.revisionPolicy ? "p07a-policy/v1" : "unknown",
	v1LiveAuthorized: P07_A_POLICY.liveExecutionAuthorized,
	v2ProposalVersion: P07A_POLICY_V2_PROPOSAL_VERSION,
	v2ProposalActive: P07A_POLICY_V2_PROPOSAL.active,
	v2ProposalShape: proposalShape,
	defaultGateRefusal: v1Refusal,
	livePlan: planP07LiveBlock(),
	conditionsPending: [
		"explicit review of p07a-policy/v2-proposal and a new active versioned policy",
		"explicit live operator authorization and RunId",
		"separate activation of frozen P07 budget (not active)",
		"fresh non-generative preflight metadata/catalog/quota/credential isolation/account binding",
		"external quota control plane running and fresh",
		"confirmed Pi v1.10.0/exact CLI and CommandCode auth/billing checks",
		"real transport only; no testCommandOverride/simulated wrapper",
	],
};
writeJson("live-runner-prep-gate.json", livePrepGate);

const summary = {
	schemaVersion: 1,
	generatedAt: observedAt,
	offlinePrepOnly: true,
	liveExecutionPerformed: false,
	modelIdentityRevision: identityEvidence.conclusion,
	skillAuditPassed:
		contentAudit.passed &&
		exposureAudits.I0?.audit?.passed === true &&
		exposureAudits.I1?.audit?.passed === true &&
		piLoaderProbe.passes === true,
	v2ProposalInactive: true,
	liveGateClosed: v1Refusal.allowed === false,
	artifactsDir,
	files: [
		"model-identity-evidence.json",
		"skill-exposure-audit.json",
		"live-runner-prep-gate.json",
		"live-prep-summary.json",
	],
};
writeJson("live-prep-summary.json", summary);
console.log(JSON.stringify(summary, null, 2));
