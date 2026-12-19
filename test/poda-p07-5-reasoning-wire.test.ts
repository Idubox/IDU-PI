import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "../src/lab.js";
import { buildPodaV01DemoMission } from "../src/poda/p07-5-mission-fixtures.js";
import { runPodaV01Mission, type PodaV01MissionResult } from "../src/poda/p07-5-mission-runtime.js";
import {
	buildPodaCommandCodeReasoningProfile,
	buildPodaSimulatedReasoningProfile,
} from "../src/poda/p07-5-reasoning-profile.js";
import { podaDockerProbe } from "./poda-docker-probe.js";

const PI_PACKAGE_DIR = "C:/Users/elmas/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent";

function makeVerifierRepo(root: string): {
	readonly repo: string;
	readonly sha: string;
	readonly ref: string;
	readonly candidatePath: string;
	readonly evaluatorPath: string;
} {
	const repo = join(root, "verifier-repo");
	mkdirSync(join(repo, "verifier"), { recursive: true });
	cpSync(
		join(process.cwd(), "src", "poda", "verifier", "p07-5-candidate-executor.cjs"),
		join(repo, "verifier", "p07-5-candidate-executor.cjs"),
	);
	cpSync(
		join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"),
		join(repo, "verifier", "p07-5-protected-evaluator.cjs"),
	);
	execFileSync("git", ["init", "-q"], { cwd: repo });
	execFileSync("git", ["add", "."], { cwd: repo });
	execFileSync(
		"git",
		["-c", "user.name=poda-test", "-c", "user.email=poda@example.invalid", "commit", "-qm", "verifier artifacts"],
		{ cwd: repo },
	);
	const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
	return {
		repo,
		sha,
		ref: "poda-reasoning-wire-test",
		candidatePath: "verifier/p07-5-candidate-executor.cjs",
		evaluatorPath: "verifier/p07-5-protected-evaluator.cjs",
	};
}

function asResult(value: PodaV01MissionResult | { status: string }): PodaV01MissionResult {
	assert.notEqual(value.status, "rejected");
	return value as PodaV01MissionResult;
}

async function runWireScenario(params: {
	readonly effort: "off" | "low";
	readonly supportsReasoningEffort: boolean;
	readonly missionId: string;
	readonly scriptOverride?: ReadonlyArray<Record<string, unknown>>;
	readonly enableSupervised?: boolean;
}): Promise<{
	result: PodaV01MissionResult;
	modelsConfig: {
		providers: {
			poda: {
				models: Array<{
					reasoning: boolean;
					thinkingLevelMap: Record<string, string | null>;
					compat: { supportsReasoningEffort: boolean; thinkingFormat: string };
				}>;
			};
		};
	};
}> {
	const root = mkdtempSync(join(tmpdir(), `poda-reasoning-wire-${params.effort}-`));
	const verifier = makeVerifierRepo(root);
	const base = buildPodaV01DemoMission({
		missionId: params.missionId,
		verifierRepoRoot: verifier.repo,
		approvedRevisionRef: verifier.ref,
		approvedRevisionSha: verifier.sha,
		candidateExecutorArtifactPath: verifier.candidatePath,
		evaluatorArtifactPath: verifier.evaluatorPath,
		piPackageDir: PI_PACKAGE_DIR,
		operatorId: "operator-wire-test",
		authorizationReference: "P07.5-REASONING-WIRE-TEST",
		turnsOverride: [{ prompt: "Write observer-output.txt with the authorized content." }],
		budgetOverride: {
			maxTurns: 1,
			maxGenerativeProcesses: 1,
			maxGrossTokens: 20_000,
			maxNewTokens: 16_000,
			maxWallClockMs: 120_000,
			maxNativeActivityEvents: 20,
		},
		scriptOverride: (params.scriptOverride ?? [
			{
				type: "tool_calls",
				toolCalls: [
					{
						id: "call_write_wire",
						name: "write",
						arguments: { path: "observer-output.txt", content: "PODA_OBSERVER_V01" },
					},
				],
				usage: { input: 100, cached: 0, output: 20 },
			},
			{
				type: "message",
				text: "Wire capture scenario completed.",
				usage: { input: 30, cached: 0, output: 5 },
			},
		]) as Parameters<typeof buildPodaV01DemoMission>[0]["scriptOverride"],
	});
	const reasoningProfile = params.supportsReasoningEffort
		? buildPodaCommandCodeReasoningProfile({
				effort: params.effort,
				model: "poda-fake-chat",
			})
		: buildPodaSimulatedReasoningProfile({
				effort: params.effort,
				supportsReasoningEffort: false,
				model: "poda-fake-chat",
				endpointIdentity: "poda-fake-upstream-openai-compatible",
				profileId: `wire-test/${params.effort}/unsupported`,
			});
	const spec = {
		...base,
		...(params.enableSupervised
			? {
					supervisedCycle: {
						enabled: true,
						maxAttempts: 1,
						maxFeedbackChars: 800,
					},
				}
			: {}),
		executor: {
			...base.executor,
			reasoning: reasoningProfile,
		},
	};
	const result = asResult(
		await runPodaV01Mission({
			spec,
			operatorId: "operator-wire-test",
			authorizationReference: "P07.5-REASONING-WIRE-TEST",
			missionRootDir: join(root, "missions"),
		}),
	);
	const modelsConfig = JSON.parse(
		readFileSync(join(result.missionDir!, "pi-agent", "models.json"), "utf8"),
	) as {
		providers: {
			poda: {
				models: Array<{
					reasoning: boolean;
					thinkingLevelMap: Record<string, string | null>;
					compat: { supportsReasoningEffort: boolean; thinkingFormat: string };
				}>;
			};
		};
	};
	return { result, modelsConfig };
}

test("Phase A/F real Pi + simulated OpenAI-compatible provider captures explicit off/low reasoning_effort and unsupported parameter omission", async (t) => {
	const dockerVersion = await podaDockerProbe();
	if (dockerVersion.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const scenarios: Array<{
		effort: "off" | "low";
		supports: boolean;
		expectedPresent: boolean;
		expectedValue: string | null;
	}> = [
		{ effort: "off", supports: true, expectedPresent: true, expectedValue: "off" },
		{ effort: "low", supports: true, expectedPresent: true, expectedValue: "low" },
		{ effort: "low", supports: false, expectedPresent: false, expectedValue: null },
	];
	for (const scenario of scenarios) {
		const missionId = `poda-reasoning-wire-${scenario.effort}-${scenario.supports ? "supported" : "unsupported"}`;
		const { result, modelsConfig } = await runWireScenario({
			effort: scenario.effort,
			supportsReasoningEffort: scenario.supports,
			missionId,
		});
		assert.equal(result.status, "completed", result.reasons.join("; "));
		assert.equal(result.verification?.passed, true);
		assert.equal(result.broker.realProviderCalls, 0);
		const model = modelsConfig.providers.poda.models[0]!;
		assert.equal(model.reasoning, true);
		assert.equal(model.thinkingLevelMap.off, scenario.supports ? "off" : "none");
		assert.equal(model.thinkingLevelMap.low, "low");
		assert.equal(model.compat.supportsReasoningEffort, scenario.supports);
		assert.equal(model.compat.thinkingFormat, "openai");
		const containerEvidence = result.containers[0]!;
		assert.equal(containerEvidence.reasoningProfile?.requested.effort, scenario.effort);
		assert.equal(containerEvidence.reasoningProfile?.effective.piCliThinkingLevel, scenario.effort);
		assert.equal(
			containerEvidence.reasoningProfile?.effective.piModelsConfig.compat.supportsReasoningEffort,
			scenario.supports,
		);
		assert.equal(
			containerEvidence.reasoningProfile?.observed.effectiveEffort.status,
			"unknown",
		);
		const completed = result.broker.requests.filter((record) => record.status === "completed");
		assert.ok(completed.length >= 2, `expected 2 completed requests, got ${completed.length}`);
		for (const record of completed) {
			const reasoning = record.reasoning as Record<string, unknown>;
			const parameterSent = reasoning.parameterSent as Record<string, unknown>;
			assert.equal(reasoning.requestedEffort, scenario.effort);
			assert.equal(
				reasoning.endpointAcceptance,
				scenario.supports ? "unknown" : "unsupported",
			);
			assert.equal(typeof reasoning.evidenceProvenance, "string");
			assert.equal(parameterSent.present, scenario.expectedPresent);
			if (scenario.expectedPresent) {
				assert.equal(parameterSent.field, "reasoning_effort");
				assert.equal(parameterSent.value, scenario.expectedValue);
			} else {
				assert.equal(parameterSent.field, null);
				assert.equal(parameterSent.value, null);
			}
			const effective = reasoning.effectiveEffort as Record<string, unknown>;
			assert.equal(effective.status, "unknown");
			assert.equal(effective.value, null);
		}
		const telemetry = result.turns[0]?.requestTelemetry ?? [];
		assert.equal(telemetry.length, completed.length);
		assert.equal(
			telemetry.every(
				(record) =>
					record.reasoning.requestedEffort === scenario.effort &&
					record.reasoning.parameterSent.present === scenario.expectedPresent &&
					record.reasoning.parameterSent.value === scenario.expectedValue &&
					record.reasoning.effectiveEffort.status === "unknown" &&
					record.reasoning.provenance.requested === "mission_reasoning_profile" &&
					record.reasoning.provenance.parameterSent === "broker_request_body_capture" &&
					record.reasoning.provenance.endpointAcceptance ===
						"mission_profile_metadata_not_endpoint_verified",
			),
			true,
		);
		const accountingText = readFileSync(
			join(result.missionDir!, "broker-state", "accounting.jsonl"),
			"utf8",
		);
		assert.equal(accountingText.includes("Write observer-output.txt with the authorized content."), false);
		assert.equal(accountingText.includes("Wire capture scenario completed."), false);
	}
});

test("Phase E real Pi + simulated provider HTTP 400 is provider_error, not context zero and not functional success", async (t) => {
	const dockerVersion = await podaDockerProbe();
	if (dockerVersion.code !== 0) return t.skip("Docker with Linux containers and the local node:24 image unavailable");
	const { result, modelsConfig } = await runWireScenario({
		effort: "off",
		supportsReasoningEffort: true,
		missionId: "poda-reasoning-wire-http400",
		enableSupervised: true,
		scriptOverride: [{ type: "error", statusCode: 400 }],
	});
	assert.equal(result.status, "failed");
	assert.equal(result.verification?.passed, false);
	assert.equal(result.broker.realProviderCalls, 0);
	const model = modelsConfig.providers.poda.models[0]!;
	assert.equal(model.reasoning, true);
	assert.equal(model.thinkingLevelMap.off, "off");
	const failed = result.broker.requests.filter((record) => record.status === "failed");
	assert.equal(failed.length, 1);
	const reasoning = failed[0]?.reasoning as Record<string, unknown>;
	const parameterSent = reasoning.parameterSent as Record<string, unknown>;
	assert.equal(parameterSent.present, true);
	assert.equal(parameterSent.field, "reasoning_effort");
	assert.equal(parameterSent.value, "off");
	const telemetry = result.turns[0]?.requestTelemetry ?? [];
	assert.equal(telemetry.length, 1);
	const request = telemetry[0]!;
	assert.equal(request.termination, "provider_error");
	assert.equal(request.errorPresent, true);
	assert.equal(request.errorHttpStatus, 400);
	assert.equal(request.usage.source, "unknown");
	assert.equal(request.usage.observedProviderUsage, false);
	assert.equal(request.usage.input, null);
	assert.equal(request.usage.output, null);
	assert.equal(request.usage.reasoning, null);
	assert.equal(request.usage.gross, null);
	assert.equal(request.usage.newTokens, null);
	assert.match(String(request.usage.note), /not proof of zero consumption/);
	assert.equal(result.containers[0]?.contextObservation?.observedContextTokens, null);
	assert.equal(result.containers[0]?.contextObservation?.nearCompactionThreshold, null);
	assert.equal(result.containers[0]?.contextObservation?.observationSource, "unknown");
	const attempt = result.supervisedCycle?.attempts?.[0];
	assert.equal(attempt?.functionalSuccess, false);
	assert.equal(attempt?.terminationClasses?.includes("provider_error"), true);
	assert.equal(result.turns[0]?.requestTelemetry?.[0]?.termination, "provider_error");
});
