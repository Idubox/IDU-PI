import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	auditHistoricalStockS0Mismatch,
	classifyObservedToolSurface,
	describeBillingVariationObservation,
	evaluateCockpitContinuityEconomicsShadow,
	P051_CONTINUITY_EVIDENCE,
	P06_OPERATOR_BASELINE_REFERENCE,
	preparePiCockpitLaunchDescriptor,
	spawnPiCockpitProcess,
	verifyCockpitZeroGenerativeRequests,
} from "../src/poda/pi-cockpit-runtime.js";
import {
	buildP01ToP05CorpusRecoveryProposal,
	buildP053CrossExecutorPrepSpec,
	createP052CockpitD0Corpus,
	P052_COCKPIT_PILOT_FROZEN_BUDGET,
	runP052ExternalVerifier,
	runP052InteractivePilotPrepOffline,
	verifyP052BaselineExpectedDefect,
} from "../src/poda/p05-2-continuity-prep.js";
import { runPodaCli } from "../src/poda/cli-cockpit.js";
import { unwrapCmdExecutable } from "../src/cmdline.js";

/** These two tests drive the real Pi CLI; where it is not installed (CI) they say so instead of waiting on it. */
function piMissing(): boolean {
	// Only the system's answer that there is no such program skips: a Pi that is installed but broken fails the test.
	const resolved = unwrapCmdExecutable("pi", ["--version"]);
	const probe = spawnSync(resolved.command, resolved.args, { encoding: "utf8", timeout: 20_000, shell: false });
	return (probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

async function runPiRpcInteraction(params: {
	descriptor: ReturnType<typeof preparePiCockpitLaunchDescriptor>;
	messages: string[];
	timeoutMs?: number;
}) {
	const child = spawnPiCockpitProcess(params.descriptor, { stdio: "pipe" });
	let spawnError: Error | null = null;
	child.on("error", (error) => {
		spawnError = error;
	});
	child.stdin?.on("error", () => {});
	const events: any[] = [];
	let stdoutBuf = "";
	let stderrText = "";
	child.stdout?.on("data", (chunk) => {
		stdoutBuf += chunk.toString("utf8");
		const lines = stdoutBuf.split(/\r?\n/);
		stdoutBuf = lines.pop() ?? "";
		for (const raw of lines) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			try {
				events.push(JSON.parse(trimmed));
			} catch {
				// Ignore non-JSON lines if any
			}
		}
	});
	child.stderr?.on("data", (chunk) => {
		stderrText += chunk.toString("utf8");
	});

	// Wait until Pi extension RPC process starts accepting stdin commands
	await new Promise((r) => setTimeout(r, 450));

	const timeoutMs = params.timeoutMs ?? 12_000;
	for (let i = 0; i < params.messages.length; i++) {
		const id = `rpc-${i}`;
		const startCount = events.length;
		await new Promise<void>((resolve, reject) => {
			// The poll is cleared on every way out, so a missing reply cannot keep the test process alive.
			const timer = setTimeout(() => {
				clearInterval(poll);
				child.kill("SIGKILL");
				reject(new Error(`RPC timeout on command "${params.messages[i]}" (stderr=${stderrText})`));
			}, timeoutMs);
			const poll = setInterval(() => {
				if (spawnError) {
					clearInterval(poll);
					clearTimeout(timer);
					reject(spawnError);
					return;
				}
				const matched = events
					.slice(startCount)
					.some((e) => e.type === "response" && e.id === id && e.success === true);
				if (matched) {
					clearInterval(poll);
					clearTimeout(timer);
					resolve();
				}
			}, 25);
			child.stdin?.write(`${JSON.stringify({ id, type: "prompt", message: params.messages[i] })}\n`);
		});
		// Allow async custom messages & UI notifications to flush before next prompt
		await new Promise((r) => setTimeout(r, 140));
	}

	child.stdin?.end();
	const exitCode = await new Promise<number>((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) return resolve(child.exitCode ?? 1);
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			resolve(1);
		}, 30_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve(code ?? 1);
		});
	});
	return { events, stderrText, exitCode };
}

test("P05.2 Interactive Pi v1.10.0 RPC Runtime: multi-turn chat, slash commands, restart recovery, cancellation, and zero cockpit LLM calls", async (t) => {
	if (piMissing()) return t.skip("Pi CLI not installed");
	const root = makeTempDir("poda-p052-rpc-");
	let httpHits = 0;
	const server = http.createServer((_req, res) => {
		httpHits += 1;
		res.statusCode = 500;
		res.end("forbidden");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address() as { port: number };

	try {
		const ws = join(root, "ws");
		const stateDir = join(root, "state");
		const fakeHome = join(root, "fake-home");
		mkdirSync(ws, { recursive: true });
		mkdirSync(fakeHome, { recursive: true });

		// Inject poisoned env vars including local proxy trap & provider API keys: launcher MUST strip them!
		const poisonedEnv: Record<string, string> = {
			...Object.fromEntries(Object.entries(process.env).filter((kv): kv is [string, string] => typeof kv[1] === "string")),
			OPENAI_API_KEY: "sk-poisoned-must-strip",
			COMMANDCODE_API_KEY: "cc_poisoned_must_strip",
			OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
		};

		const desc1 = preparePiCockpitLaunchDescriptor({
			conversationId: "conv-rpc-multi",
			projectId: "proj-p052-test",
			workspacePath: ws,
			stateRootDir: stateDir,
			homeDir: fakeHome,
			dryRun: false,
			executorMode: "simulated_stub",
			mode: "rpc",
			sourceEnv: poisonedEnv,
			simulatedResponseText: "Simulated worker completed Turn response safely",
		});

		assert.equal(desc1.isolationAudit.isolated, true);
		assert.equal(desc1.isolationAudit.remainingProviderEnvKeys.length, 0);
		assert.equal(desc1.env.PI_OFFLINE, "1");
		assert.equal("OPENAI_API_KEY" in desc1.env, false);
		assert.equal("COMMANDCODE_API_KEY" in desc1.env, false);

		const run1 = await runPiRpcInteraction({
			descriptor: desc1,
			messages: [
				"Fix layout box computation",
				"/poda-status",
				"/poda-backpack",
				"/poda-economics",
				"/poda-budget",
				"/poda-details",
				"/poda-cancel",
				"Blocked while cancelled",
				"/poda-ack-cancel",
				"Unknown command check /poda-nonexistent-check",
				"/poda-nonexistent",
			],
		});
		assert.equal(run1.exitCode, 0, run1.stderrText);

		const notifications1 = run1.events
			.filter((e) => e.type === "extension_ui_request" && e.method === "notify")
			.map((e) => String(e.message));
		assert.ok(notifications1.some((m) => m.includes("Simulated worker completed Turn response safely")));
		assert.ok(notifications1.some((m) => m.includes("PODA Continuity Economics")));
		assert.ok(notifications1.some((m) => m.includes("89.59%")));
		assert.ok(notifications1.some((m) => m.includes("PODA Backpack")));
		assert.ok(notifications1.some((m) => m.includes("cockpit cancellation active")));
		assert.ok(notifications1.some((m) => m.includes("Cockpit cancellation cleared")));
		assert.ok(notifications1.some((m) => m.includes("Unknown PODA command")));

		const zero1 = verifyCockpitZeroGenerativeRequests(
			desc1.spec.cockpitUiSessionDir,
			desc1.spec.cockpitPiAgentDir,
			desc1.spec.cockpitNetAuditLogPath,
		);
		assert.equal(zero1.verifiedZeroCockpitInferences, true, zero1.reasons.join("; "));
		assert.equal(zero1.networkAuditPreloadActive, true);
		assert.equal(zero1.blockedOutboundNetworkRequests, 0);
		assert.equal(zero1.nativeAssistantMessages, 0);
		assert.equal(zero1.providerUsageEvents, 0);
		assert.equal(zero1.cockpitCredentialLeaks, 0);

		// Restart Pi process in Process 2 against the SAME authorized conversation store & recover state!
		const desc2 = preparePiCockpitLaunchDescriptor({
			conversationId: "conv-rpc-multi",
			projectId: "proj-p052-test",
			workspacePath: ws,
			stateRootDir: stateDir,
			homeDir: fakeHome,
			dryRun: false,
			executorMode: "simulated_stub",
			mode: "rpc",
			sourceEnv: poisonedEnv,
		});
		const run2 = await runPiRpcInteraction({
			descriptor: desc2,
			messages: [
				"/poda-resume",
				"/poda-history",
				"/poda-audit",
				"Second process continuation turn",
			],
		});
		assert.equal(run2.exitCode, 0, run2.stderrText);
		const notifications2 = run2.events
			.filter((e) => e.type === "extension_ui_request" && e.method === "notify")
			.map((e) => String(e.message));
		assert.ok(notifications2.some((m) => m.includes("Recovered authorized conversation \"conv-rpc-multi\"")));
		assert.ok(notifications2.some((m) => m.includes("Historical S0 Gap")));
		assert.ok(notifications2.some((m) => m.includes("Claude Opus 5.5 High")));
		assert.ok(notifications2.some((m) => m.includes("compatible_reuse")));

		const zero2 = verifyCockpitZeroGenerativeRequests(
			desc2.spec.cockpitUiSessionDir,
			desc2.spec.cockpitPiAgentDir,
			desc2.spec.cockpitNetAuditLogPath,
		);
		assert.equal(zero2.verifiedZeroCockpitInferences, true);
		assert.equal(zero2.networkAuditPreloadActive, true);
		assert.equal(zero2.blockedOutboundNetworkRequests, 0);
		assert.equal(httpHits, 0);

		// Verify cockpit preload positively intercepts & blocks any unauthorized outbound fetch inside cockpit env
		const probeBlocked = spawnSync(
			process.execPath,
			["-e", `fetch("http://127.0.0.1:${addr.port}/v1/chat/completions", { method: "POST" }).catch((e) => { console.error(e.message); process.exit(42); })`],
			{ env: desc2.env, encoding: "utf8", timeout: 5_000 },
		);
		assert.equal(probeBlocked.status, 42);
		assert.ok(probeBlocked.stderr.includes("COCKPIT_NETWORK_FORBIDDEN"));
		assert.equal(httpHits, 0);
		const zeroAfterProbe = verifyCockpitZeroGenerativeRequests(
			desc2.spec.cockpitUiSessionDir,
			desc2.spec.cockpitPiAgentDir,
			desc2.spec.cockpitNetAuditLogPath,
		);
		assert.equal(zeroAfterProbe.verifiedZeroCockpitInferences, false);
		assert.equal(zeroAfterProbe.blockedOutboundNetworkRequests, 1);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.2 Fail-closed safety in real Pi RPC runtime: controller failure & private D2/D3 without verified ZDR block native LLM", async (t) => {
	if (piMissing()) return t.skip("Pi CLI not installed");
	const root = makeTempDir("poda-p052-failclosed-");
	try {
		const ws = join(root, "ws");
		const stateDir = join(root, "state");
		const fakeHome = join(root, "fake-home");
		mkdirSync(ws, { recursive: true });
		mkdirSync(fakeHome, { recursive: true });

		// Case A: Unavailable controller -> every prompt fails closed, 0 Pi LLM calls
		const descFail = preparePiCockpitLaunchDescriptor({
			conversationId: "conv-ctrl-down",
			workspacePath: ws,
			stateRootDir: stateDir,
			homeDir: fakeHome,
			mode: "rpc",
			simulateControllerFailure: true,
		});
		const runFail = await runPiRpcInteraction({
			descriptor: descFail,
			messages: ["Please edit my files", "/poda-status"],
		});
		assert.equal(runFail.exitCode, 0);
		const msgsFail = runFail.events
			.filter((e) => e.type === "extension_ui_request" && e.method === "notify")
			.map((e) => String(e.message));
		assert.ok(msgsFail.some((m) => m.includes("PODA controller unavailable: blocked native Pi inference fail-closed.")));
		assert.equal(
			verifyCockpitZeroGenerativeRequests(descFail.spec.cockpitUiSessionDir, descFail.spec.cockpitPiAgentDir).verifiedZeroCockpitInferences,
			true,
		);

		// Case B: D2 private data without verified ZDR/no-training -> abstains deterministically!
		const descPriv = preparePiCockpitLaunchDescriptor({
			conversationId: "conv-priv-nozdr",
			workspacePath: ws,
			stateRootDir: join(root, "state-priv"),
			homeDir: fakeHome,
			dryRun: false,
			executorMode: "simulated_stub",
			mode: "rpc",
			requireZdrForPrivate: true,
			privateProviderZdrVerified: false,
		});
		const runPriv = await runPiRpcInteraction({
			descriptor: descPriv,
			messages: ["Check secret customer token=private data", "/poda-details"],
		});
		assert.equal(runPriv.exitCode, 0);
		const msgsPriv = runPriv.events
			.filter((e) => e.type === "extension_ui_request" && e.method === "notify")
			.map((e) => String(e.message));
		assert.ok(msgsPriv.some((m) => m.includes("R3_ABSTAIN") || m.includes("ABSTAINED")));
		assert.equal(
			verifyCockpitZeroGenerativeRequests(descPriv.spec.cockpitUiSessionDir, descPriv.spec.cockpitPiAgentDir).verifiedZeroCockpitInferences,
			true,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.2 Continuity economics, bounded audits, P06 reference, CLI print-command, and offline 2-turn pilot prep ($0.00)", async () => {
	const root = makeTempDir("poda-p052-audits-");
	try {
		// 1. P05.1 Continuity evidence & non-binding computeCacheSwitchEconomics
		assert.equal(P051_CONTINUITY_EVIDENCE.compatibleResumeTurn2FirstStepCacheRatio, 0.8959);
		assert.equal(P051_CONTINUITY_EVIDENCE.hotBackpackSwitchTurn3FirstStepCacheRatio, 0);
		const stayShadow = evaluateCockpitContinuityEconomicsShadow({
			prefixTokens: 15_229,
			hotSwitchRequested: false,
			currentPricing: {
				provider: "commandcode",
				model: "deepseek/deepseek-v4.1-flash",
				inputUsdPerMTok: 0.14,
				cacheReadUsdPerMTok: 0.014,
				cacheWriteUsdPerMTok: 0.14,
				cacheWriteMode: "replacement_rate",
				effortChangeInvalidatesCache: false,
				pricingVerifiedAt: "2026-12-14T00:00:00Z",
			},
			targetPricing: {
				provider: "commandcode",
				model: "deepseek/deepseek-v4.1-flash",
				inputUsdPerMTok: 0.14,
				cacheReadUsdPerMTok: 0.014,
				cacheWriteUsdPerMTok: 0.14,
				cacheWriteMode: "replacement_rate",
				effortChangeInvalidatesCache: false,
				pricingVerifiedAt: "2026-12-14T00:00:00Z",
			},
		});
		assert.equal(stayShadow.shadowOnlyNonBinding, true);
		assert.equal(stayShadow.recommendation, "prefer_compatible_resume_when_capabilities_suffice");
		assert.ok((stayShadow.switchEconomics?.totalSwitchMarginUsdEq ?? 0) > 0);

		const unknownShadow = evaluateCockpitContinuityEconomicsShadow({
			prefixTokens: 1000,
			hotSwitchRequested: true,
		});
		assert.equal(unknownShadow.switchEconomics, null);

		// 2. Historical S0 audit proves exact causes (corpus omitted, taskClass difference, anti-pooling)
		const histAudit = auditHistoricalStockS0Mismatch();
		assert.equal(histAudit.totalLoadedRecords, 10);
		assert.equal(histAudit.stockS0CountInLoadedCorpus, 0);
		assert.equal(histAudit.unlabeledModalitySmallEditCount, 6);
		assert.equal(histAudit.p043a4DefinedStockS0ArmsCount, 3);
		assert.equal(histAudit.p043a4StockS0TaskClass, "multi_module");

		// 3. Tool surface distinction & billing invariance
		const toolAudit = classifyObservedToolSurface({
			declaredTools: ["read", "edit", "write", "bash", "grep", "find", "ls"],
			exposedArgsToolsFlag: "read,edit,write,bash,grep,find,ls",
			observedToolNames: ["bash", "write"],
		});
		assert.equal(toolAudit.declaredCount, 7);
		assert.deepEqual(toolAudit.declaredButNotObservedTools, ["read", "edit", "grep", "find", "ls"]);
		const billAudit = describeBillingVariationObservation({
			billingKind: "subscription",
			observedMeteredUsd: 0,
			deltaCredits: 0,
			deltaQuota5hPp: 0,
		});
		assert.equal(billAudit.classification, "no_observable_variation");
		assert.equal(billAudit.provesUniversalFree, false);

		// 4. P06 Baseline Reference preserved strictly as observational
		assert.equal(P06_OPERATOR_BASELINE_REFERENCE.orchestratorModel, "Claude Opus 5.5 High");
		assert.equal(P06_OPERATOR_BASELINE_REFERENCE.epistemicKind, "observational_only_not_controlled_benchmark");
		assert.equal(P06_OPERATOR_BASELINE_REFERENCE.autoExecuteForbidden, true);

		// 5. CLI launcher `idu-pi poda cockpit --print-command` works cleanly without spawning models
		const cliExit = await runPodaCli([
			"cockpit",
			"--conversation",
			"cli-print-test",
			"--state-dir",
			join(root, "cli-state"),
			"--workspace",
			root,
			"--print-command",
			"--json",
		]);
		assert.equal(cliExit, 0);

		// 6. P05.2 Future 2-Turn Interactive Pilot Offline Prep ($0.00, 0 inferences)
		const prep = runP052InteractivePilotPrepOffline(join(root, "p052-prep"));
		assert.equal(prep.dryRunOnly, true);
		assert.equal(prep.authorizedLiveSpendUsd, 0);
		assert.equal(prep.executedModelInferences, 0);
		assert.equal(prep.liveExecutionBlockedUntilApproved, true);
		assert.equal(prep.frozenBudget.maxWorkerProcesses, 2);
		assert.equal(prep.frozenBudget.maxCockpitGenerativeInferences, 0);
		assert.equal(prep.frozenBudget.perTurnMaxGrossTokens, 400_000);
		assert.equal(prep.frozenBudget.perTurnMaxNewTokens, 80_000);
		assert.equal(prep.frozenBudget.perTurnMaxTurnEndEvents, 22);
		assert.equal(prep.frozenBudget.perTurnMaxWallClockMs, 150_000);
		assert.equal(prep.baselineFailedAsExpected, true);
		assert.equal(prep.verifierIntegrityOk, true);
		assert.equal(prep.cockpitIsolated, true);

		// Verify new corpus passes Stage 1 & Stage 2 only when implemented correctly
		const cWs = join(root, "verify-ws");
		const cVer = join(root, "verify-hidden");
		const layout = createP052CockpitD0Corpus(cWs, cVer);
		assert.equal(verifyP052BaselineExpectedDefect(cWs).failedAsExpected, true);
		assert.equal(runP052ExternalVerifier({ layout, stage: 1 }).passed, false);
		writeFileSync(
			layout.files.measurePath,
			"export function computeContentSpan(w, p) { return Math.max(0, Math.round(w)) + 2 * Math.max(0, Math.round(p)); }\n",
			"utf8",
		);
		assert.equal(runP052ExternalVerifier({ layout, stage: 1 }).passed, true);
		assert.equal(runP052ExternalVerifier({ layout, stage: 2 }).passed, false);
		writeFileSync(
			layout.files.viewportPath,
			'import { computeContentSpan } from "./measure.js";\nexport function formatViewportLine(s) { return `${s.label}:${computeContentSpan(s.width, s.padding)}px`; }\n',
			"utf8",
		);
		assert.equal(runP052ExternalVerifier({ layout, stage: 2 }).passed, true);

		// 7. Bounded P01-P05 corpus recovery proposal & P05.3 cross-executor prep (offline only)
		const proposal = buildP01ToP05CorpusRecoveryProposal();
		assert.equal(proposal.implementedInLiveRuntime, true);
		assert.equal(proposal.parallelMemoryForbidden, true);
		assert.ok(proposal.designInvariants.noTemporalLeakage.includes("strict"));
		assert.ok(proposal.expectedRecoverableSources.some((s) => s.milestone === "P04.3-A.4"));

		const p053 = buildP053CrossExecutorPrepSpec();
		assert.equal(p053.milestone, "P05.3");
		assert.equal(p053.liveExecutionAuthorized, false);
		assert.equal(p053.proposedBudgetCeiling.maxWorkerProcesses, 2);
		assert.equal(p053.proposedBudgetCeiling.maxCockpitInferences, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
