import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	P07_ASSISTANCE_SKILL_CONTENT,
	P07_ASSISTANCE_SKILL_SHA256,
	P07_FROZEN_PROFILE_MANIFESTS,
	compileP07InspectionCapsule,
} from "../src/poda/p07-ablation.js";
import {
	P07_A_BUDGET,
	P07_A_POLICY,
	P07_A_RUN_ORDER,
	P07_MANDATORY_CONTROLS,
	P07_MODEL_REVISION_OBSERVATION,
	P07_OPTIONAL_SKILL_ID,
	P07_OPTIONAL_SKILL_NAME,
	P07_POLICY_VERSION,
	P07_SERVICE_WINDOW_PROVENANCE,
} from "../src/poda/p07-policy.js";
import {
	P07_APPROVED_CONTROL_ANCHORS,
	type P07ApprovedControlAnchors,
} from "../src/poda/p07-approved-controls.js";
import {
	captureP07FrozenControlIntegrity,
	computeP07ActivePolicySha256,
} from "../src/poda/p07-control-integrity.js";
import type { P07LiveHostContext } from "../src/poda/p07-host-controls.js";
import type { P07IsolationObservation } from "../src/poda/p07-isolation.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";
import {
	P07A_POLICY_V2_PROPOSAL,
	P07A_POLICY_V2_PROPOSAL_VERSION,
	evaluateP07V2ProposalShape,
	isP07V2ProposalActive,
} from "../src/poda/p07-policy-v2-proposal.js";
import {
	applyPiCompiledBackpackSkillArgs,
	describePiSkillLaunchExposure,
	RealStockExecutorAdapter,
} from "../src/poda/real-executor.js";
import {
	P07_PI_SKILL_DISCOVERY_MECHANISM,
	auditP07AssistanceSkillContent,
	auditP07SkillMaterializationExposure,
	buildP07SkillLifecycleRecord,
	inspectP07PiSkillConsultation,
} from "../src/poda/p07-skill-audit.js";
import {
	buildP07ServiceIdentitySnapshot,
	collectP07CommandCodeCatalogEvidence,
	compareP07ResponseIdentityStability,
	compareP07ServiceIdentitySnapshots,
	inferP07ObservedRevisionFromMetadata,
	validateP07ServiceIdentitySnapshot,
	type P07CommandCodeCatalogEvidence,
	type P07PiAssistantResponseMetadata,
} from "../src/poda/p07-service-identity.js";
import {
	buildP07LiveExecutorConfig,
	evaluateP07LiveActivationGate,
	evaluateP07LiveExecutorTransport,
	evaluateP07LiveRunOutcome,
	planP07LiveBlock,
	runP07LiveBlock,
	type P07LiveActivePolicy,
} from "../src/poda/p07-live-runner.js";

function tmp(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

const catalogEntryFixture = {
	id: "deepseek/deepseek-v4.1-flash",
	object: "model",
	created: 1797289925,
	owned_by: "command-code",
	name: "DeepSeek V4.1 Flash (latest)",
	context_length: 1_000_000,
	supported_endpoints: ["/chat/completions", "/responses", "/messages"],
	aliases: [],
	behaviorProfile: "standard-v1",
	reasoningEfforts: ["off", "low", "high", "max"],
};

function fakeCatalogFetch(entry: Record<string, unknown> | null = catalogEntryFixture): typeof fetch {
	return (async () =>
		new Response(
			JSON.stringify({
				object: "list",
				data: entry ? [entry] : [],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		)) as unknown as typeof fetch;
}

function catalogEvidence(entry: Record<string, unknown> | null = catalogEntryFixture): P07CommandCodeCatalogEvidence {
	return {
		sourceUrl: "https://api.commandcode.ai/provider/v1/models",
		fetchedAt: "2026-12-14T22:00:00.000Z",
		httpStatus: 200,
		modelPresent: Boolean(entry),
		model: entry
			? {
					id: String(entry.id),
					object: String(entry.object),
					created: Number(entry.created),
					owned_by: String(entry.owned_by),
					name: String(entry.name),
					context_length: Number(entry.context_length),
					supported_endpoints: [...(entry.supported_endpoints as string[])],
					aliases: [],
					behaviorProfile: String(entry.behaviorProfile),
					reasoningEfforts: [...(entry.reasoningEfforts as string[])],
					rawSha256: "fixture-catalog-entry-sha",
					stableSha256: "fixture-catalog-stable-sha",
				}
			: null,
		dataCount: entry ? 116 : 0,
		explicitRevisionFieldPaths: [],
		hasExplicitRevisionMetadata: false,
		error: entry ? null : "requested model absent from catalog",
	};
}

function buildSnapshot(overrides: Partial<Parameters<typeof buildP07ServiceIdentitySnapshot>[0]> = {}) {
	return buildP07ServiceIdentitySnapshot({
		capturedAt: "2026-12-14T22:00:00.000Z",
		phase: "before_task_run",
		accountLabel: "cc-0123456789ab",
		subscriptionLabel: "commandcode-experimental",
		credentialEnvIsolationVerified: true,
		harnessVersion: "1.10.0",
		catalog: catalogEvidence(),
		experimentalWindow: {
			windowId: "p07-a-window-test",
			startedAt: "2026-12-14T22:00:00.000Z",
			taskRunKey: "p07-task-a:I0",
		},
		...overrides,
	});
}

test("P07.2 v2 proposal is inactive, preserves v1/budget/controls/order and captures the service identity tuple", () => {
	assert.equal(P07A_POLICY_V2_PROPOSAL_VERSION, "p07a-policy/v2-proposal");
	assert.equal(isP07V2ProposalActive(), false);
	assert.equal(P07A_POLICY_V2_PROPOSAL.active, false);
	assert.equal(P07A_POLICY_V2_PROPOSAL.preservesActivePolicyVersion, P07_POLICY_VERSION);
	assert.equal(P07A_POLICY_V2_PROPOSAL.doesNotModifyV1, true);
	assert.equal(P07A_POLICY_V2_PROPOSAL.v1LiveExecutionBlockPreserved, true);
	assert.equal(P07_A_POLICY.liveExecutionAuthorized, false);
	assert.equal(P07_A_POLICY.revisionPolicy.revisionStatus, "unknown");
	assert.equal(P07_A_POLICY.revisionPolicy.effectiveRevision, null);
	const shape = evaluateP07V2ProposalShape();
	assert.equal(shape.valid, true, shape.reasons.join("; "));
	const id = P07A_POLICY_V2_PROPOSAL.serviceIdentity;
	assert.equal(id.provider, "commandcode");
	assert.equal(id.endpoint, "https://api.commandcode.ai/provider/v1");
	assert.equal(id.requestedAlias, "deepseek/deepseek-v4.1-flash");
	assert.equal(id.harness.harness, "pi");
	assert.equal(id.harness.cliVersion, "1.10.0");
	assert.equal(id.observedRevision.status, "unknown");
	assert.equal(id.observedRevision.value, null);
	assert.equal(id.observedRevision.mayBeDeclaredPinned, false);
	assert.equal(id.announcedRevision.deepSeekOfficialAnnouncementObserved, true);
	assert.equal(id.announcedRevision.proofOfCommandCodeEffectiveRevision, false);
	assert.equal(
		P07A_POLICY_V2_PROPOSAL.experimentalConduct.silentUnobservableUpdateMayStillOccur,
		true,
	);
	assert.equal(
		P07A_POLICY_V2_PROPOSAL.experimentalConduct.experiencesAreNotEvidenceOfSpecificRevision,
		true,
	);
	assert.equal(
		P07A_POLICY_V2_PROPOSAL.experimentalConduct.noActivePolicyPromotionFromServiceWindowExperiences,
		true,
	);
	assert.equal(id.experimentalWindow.allFourRunsSequential, true);
	assert.equal(id.experimentalWindow.noConcurrentTaskRuns, true);
	assert.equal(id.experimentalWindow.metadataCheckBeforeEveryTaskRun, true);
	assert.equal(id.experimentalWindow.metadataCheckAfterEveryTaskRun, true);
	assert.equal(id.experimentalWindow.stopOnObservableIdentityConfigurationRevisionOrFallbackChange, true);
	assert.equal(id.experimentalWindow.maxSequentialWallClockMs, P07_A_BUDGET.block.maxWallClockMs);
	assert.deepEqual(P07A_POLICY_V2_PROPOSAL.preservedPolicy.budget, P07_A_BUDGET);
	assert.deepEqual(P07A_POLICY_V2_PROPOSAL.preservedPolicy.mandatoryControls, P07_MANDATORY_CONTROLS);
	assert.deepEqual(P07A_POLICY_V2_PROPOSAL.preservedPolicy.taskOrder, P07_A_POLICY.tasks.orders);
	for (const required of [
		"provider",
		"endpoint",
		"accountLabel",
		"subscriptionLabel",
		"requestedAlias",
		"harness",
		"harnessVersion",
		"configuration",
		"effort",
		"announcedRevision",
		"observedRevision",
		"availableEvidence",
		"experimentalWindow",
	]) {
		assert.ok(P07A_POLICY_V2_PROPOSAL.serviceIdentityRequiredFields.includes(required as never));
	}
});

test("P07.2 catalog identity check is non-generative, detects no revision metadata, and pre/post comparison fails closed on observable changes", async () => {
	const evidence = await collectP07CommandCodeCatalogEvidence({
		fetchFn: fakeCatalogFetch(),
		nowFn: () => "2026-12-14T22:00:00.000Z",
	});
	assert.equal(evidence.httpStatus, 200);
	assert.equal(evidence.modelPresent, true);
	assert.equal(evidence.model?.id, "deepseek/deepseek-v4.1-flash");
	assert.equal(evidence.model?.name, "DeepSeek V4.1 Flash (latest)");
	assert.equal(evidence.model?.context_length, 1_000_000);
	assert.deepEqual(evidence.model?.supported_endpoints, ["/chat/completions", "/responses", "/messages"]);
	assert.deepEqual(evidence.explicitRevisionFieldPaths, []);
	assert.equal(evidence.hasExplicitRevisionMetadata, false);
	assert.equal(evidence.error, null);
	const missing = await collectP07CommandCodeCatalogEvidence({
		fetchFn: fakeCatalogFetch(null),
		nowFn: () => "2026-12-14T22:00:00.000Z",
	});
	assert.equal(missing.modelPresent, false);
	assert.ok(missing.error?.includes("absent"));

	const before = buildSnapshot();
	const validation = validateP07ServiceIdentitySnapshot(before);
	assert.equal(validation.valid, true, validation.reasons.join("; "));
	const same = buildSnapshot({ phase: "after_task_run" });
	const consistent = compareP07ServiceIdentitySnapshots(before, same);
	assert.equal(consistent.consistent, true, consistent.reasons.join("; "));
	assert.equal(consistent.stopBlockRequired, false);
	assert.match(consistent.silentUnobservableUpdateCaveat, /silent unobservable/i);

	const changedAccount = buildSnapshot({ accountLabel: "cc-ffffffffffff", phase: "after_task_run" });
	const changed = compareP07ServiceIdentitySnapshots(before, changedAccount);
	assert.equal(changed.consistent, false);
	assert.equal(changed.stopBlockRequired, true);
	assert.ok(changed.changedFieldPaths.includes("accountLabel"));

	const changedCatalog = buildSnapshot({
		phase: "after_task_run",
		catalog: { ...catalogEvidence(), model: { ...catalogEvidence().model!, stableSha256: "different-catalog-sha" } },
	});
	const catalogDiff = compareP07ServiceIdentitySnapshots(before, changedCatalog);
	assert.equal(catalogDiff.consistent, false);
	assert.ok(catalogDiff.changedFieldPaths.includes("catalog.modelEntrySha256"));

	const fallbackMeta: P07PiAssistantResponseMetadata = {
		provider: "other-provider",
		model: "other-model",
		responseModel: null,
		responseId: "resp-1",
		api: "openai-completions",
		stopReason: "stop",
		thinkingLevel: null,
		timestampMs: 1,
		usage: null,
	};
	const fallbackSnapshot = buildSnapshot({
		phase: "after_task_run",
		responseMetadata: [fallbackMeta],
	});
	assert.equal(fallbackSnapshot.fallbackDetected, true);
	assert.ok(fallbackSnapshot.fallbackReasons.some((r) => r.includes("provider")));
	const fallbackComparison = compareP07ServiceIdentitySnapshots(before, fallbackSnapshot);
	assert.equal(fallbackComparison.stopBlockRequired, true);

	const inferred = inferP07ObservedRevisionFromMetadata({
		responseMetadata: [
			{
				...fallbackMeta,
				provider: "commandcode",
				model: "deepseek/deepseek-v4.1-flash",
				responseModel: "deepseek/deepseek-v4.1-flash-1214",
			},
		],
	});
	assert.equal(inferred.status, "known");
	assert.equal(inferred.value, "1214");
	const noRevision = inferP07ObservedRevisionFromMetadata({ responseMetadata: [] });
	assert.equal(noRevision.status, "unknown");
	assert.equal(noRevision.value, null);

	const syntheticA = {
		...fallbackMeta,
		provider: "commandcode",
		model: "deepseek/deepseek-v4.1-flash",
		responseModel: null,
	};
	const syntheticB = { ...syntheticA, responseModel: "deepseek/deepseek-v4.1-flash-1017" };
	const stable = compareP07ResponseIdentityStability(["sig0"], [syntheticA]);
	assert.equal(stable.stable, false);
	const baselineSig = JSON.stringify({
		provider: syntheticA.provider,
		model: syntheticA.model,
		responseModel: syntheticA.responseModel,
	});
	assert.equal(compareP07ResponseIdentityStability([baselineSig], [syntheticA]).stable, true);
	assert.equal(compareP07ResponseIdentityStability([baselineSig], [syntheticA, syntheticB]).stable, false);
});

test("P07.2 skill content and exposure audit: no task answers/verifier leak, materialized only in I1, explicit --skill preserves --no-skills", async () => {
	const root = tmp("p07-skill-audit-");
	try {
		const contentAudit = auditP07AssistanceSkillContent();
		assert.equal(contentAudit.passed, true, JSON.stringify(contentAudit));
		assert.equal(contentAudit.hashMatches, true);
		assert.equal(contentAudit.actualSha256, P07_ASSISTANCE_SKILL_SHA256);
		assert.equal(contentAudit.taskAgnosticGuidanceOnly, true);
		assert.deepEqual(contentAudit.forbiddenSpecificMatches, []);
		assert.deepEqual(contentAudit.verifierLeakMatches, []);
		assert.deepEqual(contentAudit.conflictingInstructionMatches, []);

		const tainted = auditP07AssistanceSkillContent(
			`${P07_ASSISTANCE_SKILL_CONTENT}\nforceOn and hidden-a-1\nmodify the visible tests\nverifyP07TaskDetailed`,
		);
		assert.equal(tainted.passed, false);
		assert.ok(tainted.forbiddenSpecificMatches.length > 0);
		assert.ok(tainted.verifierLeakMatches.length > 0);
		assert.ok(tainted.conflictingInstructionMatches.length > 0);

		const inspectI0 = await compileP07InspectionCapsule({
			taskId: "p07-task-a",
			profileId: "I0",
			workRoot: join(root, "inspect-i0"),
		});
		const inspectI1 = await compileP07InspectionCapsule({
			taskId: "p07-task-a",
			profileId: "I1",
			workRoot: join(root, "inspect-i1"),
		});
		try {
			const i0SkillFiles = inspectI0.compiled.materializedFiles.skillFiles;
			const i1SkillFiles = inspectI1.compiled.materializedFiles.skillFiles;
			assert.equal(i0SkillFiles.length, 0);
			assert.equal(i1SkillFiles.length, 1);
			const i0BaseArgs = ["--mode", "json", "--no-skills", "-p", "prompt"];
			const i0Args = applyPiCompiledBackpackSkillArgs(i0BaseArgs, i0SkillFiles);
			assert.deepEqual(i0Args, i0BaseArgs);
			const i1Args = applyPiCompiledBackpackSkillArgs(i0BaseArgs, i1SkillFiles);
			assert.ok(i1Args.includes("--no-skills"));
			assert.ok(i1Args.includes("--skill"));
			assert.equal(i1Args[i1Args.indexOf("--skill") + 1], i1SkillFiles[0]);
			assert.ok(i1Args.indexOf("--skill") < i1Args.indexOf("-p"));

			const i0Exposure = describePiSkillLaunchExposure({
				args: i0Args,
				compiledSkillFiles: i0SkillFiles,
				exposureEnabled: true,
			});
			const i1Exposure = describePiSkillLaunchExposure({
				args: i1Args,
				compiledSkillFiles: i1SkillFiles,
				exposureEnabled: true,
			});
			assert.equal(i0Exposure.source, "none");
			assert.equal(i0Exposure.explicitSkillFiles.length, 0);
			assert.equal(i0Exposure.noSkillsFlagPresent, true);
			assert.equal(i1Exposure.source, "compiled_backpack");
			assert.equal(i1Exposure.explicitSkillFiles.length, 1);
			assert.equal(i1Exposure.materializedSkillHashes.length, 1);
			assert.equal(i1Exposure.materializedSkillHashes[0].name, P07_OPTIONAL_SKILL_NAME);
			assert.equal(i1Exposure.materializedSkillHashes[0].sha256, P07_ASSISTANCE_SKILL_SHA256);
			assert.equal(i1Exposure.noSkillsFlagPresent, true);
			assert.equal(i1Exposure.autoDiscoveryDisabled, true);

			const i0Audit = auditP07SkillMaterializationExposure({
				profileId: "I0",
				launchExposure: i0Exposure,
				settingsSkillsCount: 0,
				deliveredOptionalCapabilityIds: [],
			});
			assert.equal(i0Audit.passed, true, i0Audit.reasons.join("; "));
			assert.equal(i0Audit.residualInI0, false);
			const i1Audit = auditP07SkillMaterializationExposure({
				profileId: "I1",
				launchExposure: i1Exposure,
				settingsSkillsCount: 1,
				deliveredOptionalCapabilityIds: [P07_OPTIONAL_SKILL_ID],
			});
			assert.equal(i1Audit.passed, true, i1Audit.reasons.join("; "));
			assert.equal(i1Audit.exposedViaLaunchArgs, true);
			const residual = auditP07SkillMaterializationExposure({
				profileId: "I0",
				launchExposure: i1Exposure,
				settingsSkillsCount: 1,
				deliveredOptionalCapabilityIds: [P07_OPTIONAL_SKILL_ID],
			});
			assert.equal(residual.passed, false);
			assert.equal(residual.residualInI0, true);

			const skillFile = i1SkillFiles[0];
			const sessionWithRead = [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "text", text: "I should consult the checklist." },
							{ type: "toolCall", name: "read", arguments: { path: skillFile } },
						],
					},
				},
			];
			const consulted = inspectP07PiSkillConsultation({
				sessionEntries: sessionWithRead,
				skillFiles: i1SkillFiles,
			});
			assert.equal(consulted.status, "observed");
			assert.equal(consulted.observedToolCalls[0]?.toolName, "read");
			const notConsulted = inspectP07PiSkillConsultation({
				sessionEntries: [
					{
						type: "message",
						message: {
							role: "assistant",
							content: [{ type: "text", text: `Mentioning ${P07_OPTIONAL_SKILL_NAME} is not consultation.` }],
						},
					},
				],
				skillFiles: i1SkillFiles,
			});
			assert.equal(notConsulted.status, "not_observed");
			const unknown = inspectP07PiSkillConsultation({
				sessionEntries: null,
				skillFiles: i1SkillFiles,
			});
			assert.equal(unknown.status, "unknown");
			const lifecycle = buildP07SkillLifecycleRecord({
				profileId: "I1",
				turnNumber: 1,
				launchExposure: i1Exposure,
				sessionEntries: sessionWithRead,
			});
			assert.equal(lifecycle.materialized.status, "materialized");
			assert.equal(lifecycle.exposed.status, "exposed");
			assert.equal(lifecycle.consulted.status, "observed");
			assert.equal(lifecycle.applied.status, "not_inferred_from_consultation");
			assert.equal(lifecycle.benefitObserved.status, "not_measured_in_single_turn");
			assert.ok(P07_PI_SKILL_DISCOVERY_MECHANISM.mechanism.includes("additionalSkillPaths"));

			// Real Pi v1.10.0 non-generative loader probe: --no-skills + explicit --skill loads exactly the selected skill.
			let pilotsPi: string | undefined;
			try {
				pilotsPi = resolvePilotsPiPackageDir();
			} catch {
				pilotsPi = undefined;
			}
			const piCandidates = [process.env.PI_PACKAGE_DIR, pilotsPi].filter((x): x is string => Boolean(x));
			const piPkg = piCandidates.find((c) => existsSync(join(c, "dist", "core", "resource-loader.js")));
			if (piPkg) {
				const probeRoot = join(root, "pi-probe");
				const probeSkillDir = join(probeRoot, "agent", "skills", P07_OPTIONAL_SKILL_NAME);
				const probeWs = join(probeRoot, "ws");
				mkdirSync(probeSkillDir, { recursive: true });
				mkdirSync(probeWs, { recursive: true });
				const probeSkillFile = join(probeSkillDir, "SKILL.md");
				writeFileSync(probeSkillFile, P07_ASSISTANCE_SKILL_CONTENT, "utf8");
				const moduleUrl = pathToFileURL(join(piPkg, "dist", "core", "resource-loader.js")).href;
				const mod: any = await import(moduleUrl);
				const loader = new mod.DefaultResourceLoader({
					cwd: probeWs,
					agentDir: join(probeRoot, "agent"),
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					additionalSkillPaths: [probeSkillFile],
				});
				await loader.reload();
				const loaded = loader.getSkills();
				assert.equal(loaded.skills.length, 1);
				assert.equal(loaded.skills[0].name, P07_OPTIONAL_SKILL_NAME);
				assert.equal(loaded.skills[0].filePath, probeSkillFile);
				assert.deepEqual(loaded.diagnostics, []);
			}
		} finally {
			inspectI0.cleanup();
			inspectI1.cleanup();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07.2 LIVE runner gates closed, refuses simulated transport, exposes operational plan and pair continuation rule", async () => {
	const effectiveIsolation: P07IsolationObservation = {
		schemaVersion: 1,
		observedAt: "2026-12-14T23:00:00.000Z",
		preferredMode: "effective_process_isolation",
		configCapsuleIsolation: "stock_with_residuals",
		dockerDesktop: {
			installed: true,
			cliAvailable: true,
			daemonAvailable: true,
			serverVersion: "29.7.2",
			osType: "linux",
			architecture: "x86_64",
			contextName: "desktop-linux",
			existingImageCount: 5,
			reusableForEffectiveIsolation: true,
			inventoryNote: "fixture",
		},
		effectiveProcessIsolation: {
			active: true,
			runtime: "docker",
			imageDigestPinned: true,
			nonRootUser: true,
			readOnlyRootFilesystem: true,
			workspaceOnlyMount: true,
			networkDisabled: true,
			oraclePathNotMounted: true,
			credentialsNotMounted: true,
			noNewPrivileges: true,
			capabilitiesDropped: true,
			hostProcessNamespaceIsolated: true,
			childTerminationVerified: true,
			negativeProbePassed: true,
			negativeProbe: {
				fakeSecretNamesLeaked: [],
				oracleReadable: false,
				otherAccountArtifactReadable: false,
				hostProcessTreeAccessible: false,
				credentialsReadable: false,
				probeMode: "container_runtime",
			},
			details: ["fixture"],
		},
	};
	const activePolicy: P07LiveActivePolicy = {
		policyVersion: "p07a-policy/v2",
		status: "active",
		liveExecutionAuthorized: true,
		unknownRevisionServiceWindowAllowed: true,
		serviceWindowRulesAccepted: true,
		acknowledgesUnobservableSilentUpdate: true,
		noPromotionFromServiceWindowExperiences: true,
		serviceWindowProvenance: P07_SERVICE_WINDOW_PROVENANCE,
		descriptiveAnalysisOnly: true,
		mandatoryControls: [...P07_MANDATORY_CONTROLS],
		taskOrders: P07_A_POLICY.tasks.orders,
		turnsPerTaskRun: 2,
		budget: P07_A_BUDGET,
	};
	const fixtureHost: P07LiveHostContext = {
		schemaVersion: 1,
		observedAt: "2026-12-14T23:00:00.000Z",
		observedHeadCommitSha: "a".repeat(40),
		headCommitObservationError: null,
		piVersion: { observed: true, version: "1.10.0", source: "fixture", error: null },
		commandCodeCliVersion: { observed: true, version: "1.96.2", source: "fixture", error: null },
		commandCodeConfig: { observed: true, sha256: "c".repeat(64), source: "fixture", error: null },
		commandCodeCredential: { available: true, source: "fixture", parentEnvHasCommandCodeApiKey: false },
		credentialEnvIsolation: { isolated: true, forbiddenKeysDetected: [] },
		isolation: effectiveIsolation,
	};
	const fixtureAnchors: P07ApprovedControlAnchors = {
		...P07_APPROVED_CONTROL_ANCHORS,
		approvedActivePolicyHashes: [computeP07ActivePolicySha256(activePolicy)],
	};
	const snapshot = captureP07FrozenControlIntegrity();
	const auth = {
		authorizationReference: "future-explicit-test-auth",
		runId: "p07-a-live-test",
		operator: "test-operator",
		authorizedAt: "2026-12-14T23:00:00.000Z",
		policyVersion: "p07a-policy/v2",
		commitSha: "a".repeat(40),
		policySha256: computeP07ActivePolicySha256(activePolicy),
		budgetSha256: snapshot.budgetSha256,
		profileManifestFingerprints: snapshot.profileManifestFingerprints,
		skillSha256: snapshot.skillSha256,
		verifierSha256: snapshot.verifierSha256,
		hostConfigSha256: "c".repeat(64),
	};
	const providerBinding = {
		accountLabel: "cc-0123456789ab",
		subscriptionLabel: "commandcode-experimental",
		credentialEnvIsolationVerified: true,
		harnessVersion: "1.10.0",
		tariffVerifiedAt: "2026-12-14T23:00:00.000Z",
	};
	const allowed = evaluateP07LiveActivationGate({
		authorization: auth,
		activePolicy,
		observedRevision: P07_MODEL_REVISION_OBSERVATION,
		budgetActivated: true,
		providerBinding,
		hostContext: fixtureHost,
		approvedAnchors: fixtureAnchors,
	});
	assert.equal(allowed.allowed, true, allowed.reasons.join("; "));
	assert.equal(allowed.unknownRevisionServiceWindow, true);
	assert.match(allowed.silentUnobservableUpdateCaveat, /silent unobservable/i);

	const v1Policy = { ...activePolicy, policyVersion: P07_POLICY_VERSION };
	const v1Gate = evaluateP07LiveActivationGate({
		authorization: { ...auth, policyVersion: P07_POLICY_VERSION },
		activePolicy: v1Policy,
		observedRevision: P07_MODEL_REVISION_OBSERVATION,
		budgetActivated: true,
		providerBinding,
		hostContext: fixtureHost,
		approvedAnchors: fixtureAnchors,
	});
	assert.equal(v1Gate.allowed, false);
	assert.ok(v1Gate.reasons.some((r) => r.includes("v1 remains blocked")));
	const proposalPolicy = { ...activePolicy, policyVersion: P07A_POLICY_V2_PROPOSAL_VERSION };
	const proposalGate = evaluateP07LiveActivationGate({
		authorization: { ...auth, policyVersion: P07A_POLICY_V2_PROPOSAL_VERSION },
		activePolicy: proposalPolicy,
		observedRevision: P07_MODEL_REVISION_OBSERVATION,
		budgetActivated: true,
		providerBinding,
		hostContext: fixtureHost,
		approvedAnchors: fixtureAnchors,
	});
	assert.equal(proposalGate.allowed, false);
	assert.ok(proposalGate.reasons.some((r) => r.includes("proposal is inactive")));
	const noBudget = evaluateP07LiveActivationGate({
		authorization: auth,
		activePolicy,
		observedRevision: P07_MODEL_REVISION_OBSERVATION,
		budgetActivated: false,
		providerBinding,
		hostContext: fixtureHost,
		approvedAnchors: fixtureAnchors,
	});
	assert.equal(noBudget.allowed, false);
	assert.ok(noBudget.reasons.some((r) => r.includes("budget is not activated")));
	const changedBudget = evaluateP07LiveActivationGate({
		authorization: auth,
		activePolicy: {
			...activePolicy,
			budget: {
				...P07_A_BUDGET,
				taskRun: { ...P07_A_BUDGET.taskRun, maxGrossTokens: 300_001 as number },
			} as unknown as typeof P07_A_BUDGET,
		},
		observedRevision: P07_MODEL_REVISION_OBSERVATION,
		budgetActivated: true,
		providerBinding,
		hostContext: fixtureHost,
		approvedAnchors: fixtureAnchors,
	});
	assert.equal(changedBudget.allowed, false);
	assert.ok(changedBudget.reasons.some((r) => r.includes("budget differs")));
	assert.equal(
		evaluateP07LiveActivationGate({
			authorization: null,
			activePolicy: null,
			observedRevision: null,
			budgetActivated: false,
		}).allowed,
		false,
	);

	const plan = planP07LiveBlock();
	assert.equal(plan.mode, "LIVE_PREPARED_NOT_AUTHORIZED");
	assert.equal(plan.currentPolicyState.v1LiveExecutionAuthorized, false);
	assert.equal(plan.currentPolicyState.v2ProposalActive, false);
	assert.deepEqual(
		plan.runs.map((r) => `${r.taskId}:${r.profileId}:${r.turns}`),
		[
			"p07-task-a:I0:2",
			"p07-task-a:I1:2",
			"p07-task-b:I1:2",
			"p07-task-b:I0:2",
		],
	);
	assert.deepEqual(plan.budget, P07_A_BUDGET);
	assert.equal(plan.transportPolicy.simulatedTransportForbidden, true);
	assert.equal(plan.transportPolicy.testCommandOverrideForbidden, true);
	assert.equal(plan.metadataPolicy.checkBeforeAndAfterEveryTaskRun, true);
	assert.equal(plan.metadataPolicy.stopOnIdentityConfigurationRevisionOrFallbackChange, true);
	assert.equal(plan.isolationPolicy.osKernelSandboxActive, false);
	assert.equal(plan.isolationPolicy.oracleOutsideWorkspace, true);
	assert.equal(plan.skillLifecycle.consultationNeverForced, true);

	const root = tmp("p07-live-gate-");
	try {
		const refusedNull = await runP07LiveBlock(null);
		assert.equal(refusedNull.status, "blocked_before_execution");
		assert.equal(refusedNull.liveExecutionPerformed, false);
		const binding = providerBinding;
		const refusedV1 = await runP07LiveBlock({
			rootDir: root,
			budgetActivated: true,
			authorization: { ...auth, policyVersion: P07_POLICY_VERSION },
			activePolicy: v1Policy,
			observedRevision: P07_MODEL_REVISION_OBSERVATION,
			providerBinding: binding,
			quotaControlPlane: { dir: join(root, "quota"), account: binding.accountLabel },
		});
		assert.equal(refusedV1.status, "blocked_before_execution");
		assert.equal(refusedV1.liveExecutionPerformed, false);
		assert.ok(refusedV1.reasons.some((r) => r.includes("v1 remains blocked")));
		assert.equal(existsSync(join(root, "artifacts")), false, "blocked LIVE gate must not create artifacts");
		assert.equal(existsSync(join(root, "runs")), false, "blocked LIVE gate must not create workspaces");
		const refusedProposal = await runP07LiveBlock({
			rootDir: root,
			budgetActivated: true,
			authorization: { ...auth, policyVersion: P07A_POLICY_V2_PROPOSAL_VERSION },
			activePolicy: proposalPolicy,
			observedRevision: P07_MODEL_REVISION_OBSERVATION,
			providerBinding: binding,
			quotaControlPlane: { dir: join(root, "quota"), account: binding.accountLabel },
		});
		assert.equal(refusedProposal.status, "blocked_before_execution");
		assert.ok(refusedProposal.reasons.some((r) => r.includes("proposal is inactive")));
		assert.equal(existsSync(join(root, "artifacts")), false);
		assert.equal(existsSync(join(root, "runs")), false);

		const quotaReader = async () => ({}) as never;
		const baseLiveConfig = buildP07LiveExecutorConfig({
			workspacePath: join(root, "ws"),
			homeDir: join(root, "home"),
			iduHome: join(root, "idu"),
			budgetLedgerPath: join(root, "ledger.json"),
			providerBinding: binding,
			quotaReader,
			apiKeyEphemeral: "not-a-real-secret",
			authorizationReference: auth.authorizationReference,
		});
		assert.equal("testCommandOverride" in baseLiveConfig, false);
		assert.equal(baseLiveConfig.piExposeCompiledBackpackSkills, true);
		const realAdapter = new RealStockExecutorAdapter(baseLiveConfig);
		assert.equal(realAdapter.usesTestCommandOverride(), false);
		assert.equal(evaluateP07LiveExecutorTransport(realAdapter).allowed, true);
		const testAdapter = new RealStockExecutorAdapter({
			...baseLiveConfig,
			testCommandOverride: { command: process.execPath, args: ["-e", ""] },
		});
		assert.equal(testAdapter.usesTestCommandOverride(), true);
		const rejectedTransport = evaluateP07LiveExecutorTransport(testAdapter);
		assert.equal(rejectedTransport.allowed, false);
		assert.ok(rejectedTransport.reasons.some((r) => r.includes("testCommandOverride")));
		const fakeWrapper = {
			adapterId: "sim",
			harness: "pi",
			cliVersion: "1.10.0",
			dryRunSafe: false,
			canApproveSecurity: false as const,
			execute: async () => ({}) as never,
		};
		assert.equal(evaluateP07LiveExecutorTransport(fakeWrapper).allowed, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	const functionalFail = evaluateP07LiveRunOutcome({
		verifiedPass: false,
		processTermination: "completed",
		controlFailureReasons: [],
		accountingComplete: true,
		metadataConsistent: true,
		isolationEffective: true,
		budgetWithinCaps: true,
		quotaHealthy: true,
		remainingPairPending: true,
	});
	assert.equal(functionalFail.classification, "experimental_functional_fail");
	assert.equal(functionalFail.mayCompletePairedComparison, true);
	assert.equal(functionalFail.requiresNewAuthorization, false);
	assert.equal(functionalFail.automaticRetryAllowed, false);
	assert.equal(functionalFail.orderChangeAllowed, false);
	const functionalPass = evaluateP07LiveRunOutcome({
		verifiedPass: true,
		processTermination: "completed",
		controlFailureReasons: [],
		accountingComplete: true,
		metadataConsistent: true,
		isolationEffective: true,
		budgetWithinCaps: true,
		quotaHealthy: true,
		remainingPairPending: false,
	});
	assert.equal(functionalPass.classification, "experimental_functional_pass");
	assert.equal(functionalPass.mayCompletePairedComparison, false);
	const controlFailure = evaluateP07LiveRunOutcome({
		verifiedPass: false,
		processTermination: "completed",
		controlFailureReasons: ["identity metadata changed"],
		accountingComplete: true,
		metadataConsistent: false,
		isolationEffective: true,
		budgetWithinCaps: true,
		quotaHealthy: true,
		remainingPairPending: true,
	});
	assert.equal(controlFailure.classification, "control_failure");
	assert.equal(controlFailure.mayCompletePairedComparison, false);
	assert.equal(controlFailure.requiresNewAuthorization, true);
	const budgetStop = evaluateP07LiveRunOutcome({
		verifiedPass: true,
		processTermination: "completed",
		controlFailureReasons: [],
		accountingComplete: true,
		metadataConsistent: true,
		isolationEffective: true,
		budgetWithinCaps: false,
		quotaHealthy: true,
		remainingPairPending: true,
	});
	assert.equal(budgetStop.classification, "control_failure");
	assert.equal(budgetStop.requiresNewAuthorization, true);
});
