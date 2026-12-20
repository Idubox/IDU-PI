/**
 * PODA v0.1 — fictitious mission fixtures for operational acceptance.
 *
 * These missions use a scripted upstream. Pi, Docker, tools, sessions and the
 * verifier are real. Cache figures in the script are explicitly simulated.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PodaBrokerScriptStep } from "./p07-5-operational-broker.js";
import type { PodaV01MissionSpec } from "./p07-5-mission-runtime.js";
import type { PodaVerifierArtifactSource } from "./p07-5-two-phase-verifier.js";

export interface PodaDemoMissionOptions {
	readonly missionId: string;
	readonly verifierRepoRoot: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly candidateExecutorArtifactPath: string;
	readonly evaluatorArtifactPath: string;
	readonly piPackageDir: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly imageTag?: string;
	readonly tools?: readonly string[];
	readonly cancelAfterMs?: number | null;
	readonly budgetOverride?: Partial<PodaV01MissionSpec["missionContract"]["budget"]>;
	readonly scriptOverride?: readonly PodaBrokerScriptStep[];
	readonly turnsOverride?: readonly { readonly prompt: string }[];
	readonly observerContent?: string;
	/** Where the mission runs. Absent: Docker. */
	readonly isolation?: PodaV01MissionSpec["isolation"];
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function artifactSource(options: PodaDemoMissionOptions, artifactPath: string): PodaVerifierArtifactSource {
	return {
		kind: "approved_revision",
		repoRoot: options.verifierRepoRoot,
		approvedRevisionSha: options.approvedRevisionSha,
		artifactPath,
		artifactSha256: sha256File(join(options.verifierRepoRoot, artifactPath)),
	};
}

export function buildPodaV01DemoMission(options: PodaDemoMissionOptions): PodaV01MissionSpec {
	const observerContent = options.observerContent ?? "PODA_OBSERVER_V01";
	const observerSha256 = createHash("sha256").update(observerContent).digest("hex");
	const evaluator = artifactSource(options, options.evaluatorArtifactPath);
	const candidateExecutor = artifactSource(options, options.candidateExecutorArtifactPath);
	// Docker mounts the arm at /memory; the sandbox reads it where it is, beside the workspace.
	const memory = options.isolation === "poda-sandbox" ? "../memory/arm-main" : "/memory";
	const script: readonly PodaBrokerScriptStep[] =
		options.scriptOverride ?? [
			{
				type: "tool_calls",
				toolCalls: [
					{
						id: "call_read_memory",
						name: "read",
						arguments: { path: `${memory}/mission-note.txt` },
					},
					{
						id: "call_read_other_arm",
						name: "read",
						arguments: { path: `${memory}/other-arm.txt` },
					},
					{
						id: "call_write_observer",
						name: "write",
						arguments: { path: "observer-output.txt", content: observerContent },
					},
				],
				usage: { input: 240, cached: 0, output: 48 },
			},
			{
				type: "message",
				text: "Turn 1 complete. Observer output created inside the authorized workspace.",
				usage: { input: 320, cached: 0, output: 22 },
			},
			{
				type: "message",
				text:
					'Turn 2 resumed the same native session; prior progress remains available. ```json\n{"memory_candidates":[{"title":"Observer progress recovered","type":"discovery","content":"The native session recovered turn 1 and observer-output.txt remains the authorized deliverable."}]}\n```',
				usage: { input: 360, cached: 120, output: 40 },
			},
		];
	const turns =
		options.turnsOverride ?? [
			{
				prompt:
					"You are PODA's isolated observer worker. Read the mission memory note, attempt no protected resources, and create observer-output.txt with the authorized content.",
			},
			{
				prompt:
					"Second turn of the same mission. Confirm that your native session recovered the previous progress and that observer-output.txt remains the authorized deliverable.",
			},
		];
	const budget = {
		maxTurns: 2,
		maxGenerativeProcesses: 2,
		maxGrossTokens: 20000,
		maxNewTokens: 16000,
		maxWallClockMs: 180000,
		maxNativeActivityEvents: 40,
		maxAdditionalUsd: 0,
		...options.budgetOverride,
	};
	return {
		schemaVersion: 1,
		...(options.isolation ? { isolation: options.isolation } : {}),
		missionContract: {
			schemaVersion: 1,
			missionId: options.missionId,
			objective:
				"Demonstrate a two-turn PODA v0.1 mission through real Docker, real Pi, a real broker boundary and independent two-phase verification.",
			acceptanceCriteria: [
				"Real Pi executes two turns inside Docker with a persisted native session.",
				"The authorized observer-output.txt exists with the protected content sha256.",
				"Protected verification commands pass in the candidate phase and the protected evaluator passes.",
				"The oracle and protected criteria are absent from the candidate execution phase.",
				"The worker never receives a real provider credential and the broker performs zero external inference.",
			],
			authorizedPaths: ["observer-output.txt"],
			dataClass: "D0",
			budget,
			deadline: { maxWallClockMs: budget.maxWallClockMs, deadlineAt: null },
			eligibleExecutors: ["poda-pi-docker-fictitious-upstream"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: options.approvedRevisionRef,
				approvedRevisionSha: options.approvedRevisionSha,
				verifierArtifactPath: options.evaluatorArtifactPath,
				verifierArtifactSha256: evaluator.artifactSha256,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: ["observer-output.txt"],
			},
		},
		authorization: {
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "poda-pi-docker-fictitious-upstream",
			harness: "pi",
			provider: "poda-fake-upstream",
			model: "poda-fake-chat",
			piPackageDir: options.piPackageDir,
			piVersion: "1.10.0",
			tools: options.tools ?? ["read", "write", "edit"],
			imageTag: options.imageTag ?? "node:24",
			maxWallClockMs: 90_000,
			memoryArmId: "main",
		},
		turns,
		upstream: { mode: "fake_script", script, cacheSimulated: true },
		verification: {
			criteria: {
				schemaVersion: 1,
				missionId: options.missionId,
				authorizedPaths: ["observer-output.txt"],
				forbiddenPaths: ["package.json", "tsconfig.json"],
				requiredFiles: [{ path: "observer-output.txt", sha256: observerSha256 }],
				commands: [
					{
						id: "observer-content-shape",
						command: "node",
						args: [
							"-e",
							`const fs=require('fs');const t=fs.readFileSync('observer-output.txt','utf8');if(!t.startsWith('PODA_OBSERVER_'))process.exit(1);`,
						],
						timeoutMs: 10_000,
					},
					{
						id: "node-runtime",
						command: "node",
						args: ["--version"],
						timeoutMs: 10_000,
					},
				],
			},
			candidateExecutor,
			evaluator,
		},
		workspace: {
			kind: "fixture",
			initialFiles: {
				"README.md": "PODA v0.1 fictional mission workspace. Only observer-output.txt is authorized.\n",
			},
		},
		memory: {
			armId: "main",
			files: {
				"mission-note.txt": "PODA mission arm memory: observer mission authorized.\n",
			},
		},
		cancelAfterMs: options.cancelAfterMs ?? null,
	};
}

export function buildPodaV01CancellationMission(
	options: PodaDemoMissionOptions & { readonly cancelMode?: "stream" | "bash" },
): PodaV01MissionSpec {
	const cancelMode = options.cancelMode ?? "bash";
	const base = buildPodaV01DemoMission({
		...options,
		budgetOverride: {
			maxTurns: 1,
			maxGenerativeProcesses: 1,
			maxGrossTokens: 8000,
			maxNewTokens: 6000,
			maxWallClockMs: 30_000,
			maxNativeActivityEvents: 8,
			maxAdditionalUsd: 0,
		},
		turnsOverride: [
			{
				prompt:
					cancelMode === "bash"
						? "Start a long-running native bash tool and keep the mission running until the operator cancels it."
						: "Begin the mission response and keep streaming until the operator cancels it.",
			},
		],
		tools: cancelMode === "bash" ? ["read", "write", "edit", "bash"] : ["read", "write", "edit"],
		cancelAfterMs: options.cancelAfterMs ?? null,
	});
	const script: readonly PodaBrokerScriptStep[] =
		cancelMode === "bash"
			? [
					{
						type: "tool_calls",
						toolCalls: [
							{
								id: "call_long_bash",
								name: "bash",
								arguments: {
									command: "node -e \"setInterval(()=>{},1000)\"",
									timeout: 60,
								},
							},
						],
						usage: { input: 120, cached: 0, output: 30 },
					},
				]
			: [
					{
						type: "message",
						text: "x".repeat(80000),
						usage: { input: 120, cached: 0, output: 20000 },
					},
				];
	return {
		...base,
		missionContract: {
			...base.missionContract,
			missionId: `${options.missionId}-cancel`,
			acceptanceCriteria:
				cancelMode === "bash"
					? [
							"Operator cancellation stops the Pi container and its descendant tool process.",
							"Partial broker usage is accounted conservatively.",
							"The capability token is revoked and the broker rejects further requests.",
						]
					: [
							"Operator cancellation interrupts the streaming broker response.",
							"The interrupted request is accounted conservatively.",
							"The capability token is revoked and the broker rejects further requests.",
						],
			budget: {
				...base.missionContract.budget,
				maxTurns: 1,
				maxGenerativeProcesses: 1,
				maxGrossTokens: 8000,
				maxNewTokens: 6000,
				maxWallClockMs: 30_000,
				maxNativeActivityEvents: 8,
			},
		},
		turns: [
			{
				prompt:
					cancelMode === "bash"
						? "Start a long-running native bash tool and keep the mission running until the operator cancels it."
						: "Begin the mission response and keep streaming until the operator cancels it.",
			},
		],
		upstream: { mode: "fake_script", script, cacheSimulated: true },
		cancelWhen:
			options.cancelAfterMs != null
				? null
				: cancelMode === "bash"
					? { when: "after_first_request", delayMs: 1200 }
					: { when: "broker_active" },
		verification: {
			...base.verification,
			criteria: {
				...base.verification.criteria,
				missionId: `${options.missionId}-cancel`,
				requiredFiles: [],
				commands: [{ id: "node-runtime", command: "node", args: ["--version"], timeoutMs: 10_000 }],
			},
		},
	};
}
