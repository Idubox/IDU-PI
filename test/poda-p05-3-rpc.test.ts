import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { QuotaSnapshot } from "../src/types.js";
import { preparePiCockpitLaunchDescriptor, spawnPiCockpitProcess, verifyCockpitZeroGenerativeRequests } from "../src/poda/pi-cockpit-runtime.js";
import { createExternalControlPlaneQuotaResponder } from "../src/poda/p05-3-external-quota.js";
import { p053Fixture, verifyP053Stage } from "../src/poda/p05-3-pilot.js";
import { EXPLICIT_LIVE_AUTH_TOKEN } from "../src/poda/real-executor.js";
import { loadConversationHistory, loadOperationalState } from "../src/poda/stores.js";
import { unwrapCmdExecutable } from "../src/cmdline.js";

/** This test drives the real Pi CLI; where it is not installed (CI) it says so instead of waiting on it. */
function piMissing(): boolean {
	// Only the system's answer that there is no such program skips: a Pi that is installed but broken fails the test.
	const resolved = unwrapCmdExecutable("pi", ["--version"]);
	const probe = spawnSync(resolved.command, resolved.args, { encoding: "utf8", timeout: 20_000, shell: false });
	return (probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function makeCmdcSnapshot(nowMs: number, remaining5h: number): QuotaSnapshot {
	return {
		source: "cmdc",
		harness: "commandcode",
		billingModel: "plan",
		plan: null,
		meters: {
			plan: {
				id: "plan",
				label: "creditos del plan",
				windows: {
					"5h": { remainingPercent: remaining5h, resetsAt: null, resetsInSeconds: null, windowSeconds: 18000 },
					week: { remainingPercent: 97, resetsAt: null, resetsInSeconds: null, windowSeconds: 604800 },
				},
			},
		},
		capturedAt: new Date(nowMs).toISOString(),
		stale: false,
		unknownReason: null,
	};
}

function makeCodexSnapshot(nowMs: number, remaining5h: number): QuotaSnapshot {
	return {
		source: "codex",
		harness: "codex",
		billingModel: "plan",
		plan: "plus",
		meters: {
			plan: {
				id: "plan",
				label: "ChatGPT plan",
				windows: {
					"5h": {
						remainingPercent: remaining5h,
						resetsAt: "2026-12-15T02:00:00.000Z",
						resetsInSeconds: 3600,
						windowSeconds: 18000,
					},
					week: {
						remainingPercent: 90,
						resetsAt: "2026-12-19T14:00:00.000Z",
						resetsInSeconds: 7200,
						windowSeconds: 604800,
					},
				},
				models: { "gpt-6.3-astra": { available: true, note: null } },
			},
		},
		capturedAt: new Date(nowMs).toISOString(),
		stale: false,
		unknownReason: null,
	};
}

async function runRpc(descriptor: ReturnType<typeof preparePiCockpitLaunchDescriptor>, messages: string[], timeoutMs = 25_000) {
	const child = spawnPiCockpitProcess(descriptor, { stdio: "pipe" });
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
				// ignore non-JSON diagnostics
			}
		}
	});
	child.stderr?.on("data", (chunk) => {
		stderrText += chunk.toString("utf8");
	});
	await new Promise((resolve) => setTimeout(resolve, 700));
	for (let i = 0; i < messages.length; i++) {
		const id = `p053-rpc-${i}`;
		const startCount = events.length;
		await new Promise<void>((resolve, reject) => {
			// The poll is cleared on every way out, so a missing reply cannot keep the test process alive.
			const timer = setTimeout(() => {
				clearInterval(poll);
				child.kill("SIGKILL");
				reject(new Error(`P05.3 RPC timeout on message ${i} (stderr tail=${stderrText.slice(-2000)})`));
			}, timeoutMs);
			const poll = setInterval(() => {
				if (spawnError) {
					clearInterval(poll);
					clearTimeout(timer);
					reject(spawnError);
					return;
				}
				const done = events
					.slice(startCount)
					.some((entry) => entry.type === "response" && entry.id === id && entry.success === true);
				if (done) {
					clearInterval(poll);
					clearTimeout(timer);
					resolve();
				}
			}, 30);
			child.stdin?.write(`${JSON.stringify({ id, type: "prompt", message: messages[i] })}\n`);
		});
		await new Promise((resolve) => setTimeout(resolve, 350));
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

test("P05.3: real Pi RPC cockpit dispatches Turn 1 to Pi and Turn 2 to Codex via simulated transport, handing off all seven categories", async (t) => {
	if (piMissing()) return t.skip("Pi CLI not installed");
	const root = mkdtempSync(join(tmpdir(), "poda-p053-rpc-"));
	const quotaDir = join(root, "control-plane-quota");
	const auditLogPath = join(root, "control-plane-quota-audit.jsonl");
	let stopResponder: (() => void) | null = null;
	try {
		const ws = join(root, "workspace");
		const stateDir = join(root, "state");
		const iduHome = join(root, "idu-capsules");
		const fakeHome = join(root, "home");
		const stubsDir = join(root, "stubs");
		mkdirSync(ws, { recursive: true });
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(iduHome, { recursive: true });
		mkdirSync(fakeHome, { recursive: true });
		mkdirSync(stubsDir, { recursive: true });
		const fixture = p053Fixture();
		writeFileSync(join(ws, "dispatch.json"), JSON.stringify(fixture.input, null, 2), "utf8");

		const piStub = join(stubsDir, "pi-stub.mjs");
		writeFileSync(
			piStub,
			[
				'import { readFileSync, writeFileSync } from "node:fs";',
				'const data = JSON.parse(readFileSync("dispatch.json", "utf8"));',
				'data.bins = [...new Set(data.items.map((item) => item.bin))];',
				'writeFileSync("dispatch.json", JSON.stringify(data, null, 2));',
				'console.log(JSON.stringify({ type: "session", version: 3, id: "019a0000-0000-7000-8000-000000000001" }));',
				'console.log(JSON.stringify({ type: "turn_end", message: { role: "assistant", provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30 } } }));',
			].join("\n"),
			"utf8",
		);
		const codexStub = join(stubsDir, "codex-stub.mjs");
		writeFileSync(
			codexStub,
			[
				'import { readFileSync, writeFileSync } from "node:fs";',
				'const data = JSON.parse(readFileSync("dispatch.json", "utf8"));',
				"const totals = {};",
				"for (const item of data.items) totals[item.bin] = (totals[item.bin] ?? 0) + item.count;",
				'data.manifest = data.bins.map((bin) => bin + ":" + totals[bin]).join("|");',
				'writeFileSync("dispatch.json", JSON.stringify(data, null, 2));',
				'console.log(JSON.stringify({ type: "thread.started", thread_id: "019a0000-0000-7000-8000-000000000002" }));',
				'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12000, cached_input_tokens: 9000, output_tokens: 500, output_tokens_details: { reasoning_tokens: 90 } } }));',
			].join("\n"),
			"utf8",
		);

		let piQuotaCalls = 0;
		let codexQuotaCalls = 0;
		const responder = createExternalControlPlaneQuotaResponder({
			dir: quotaDir,
			experimentRunId: "p053-rpc-sim-01",
			accounts: { commandcode: "commandcode-sim-account", codex: "chatgpt-plus-sim-account" },
			sources: {
				commandcode: async () => makeCmdcSnapshot(Date.now(), piQuotaCalls++ === 0 ? 100 : 99.5),
				codex: async () => makeCodexSnapshot(Date.now(), codexQuotaCalls++ === 0 ? 90 : 89.4),
			},
			auditLogPath,
			pollIntervalMs: 15,
		});
		stopResponder = responder.start();

		const desc = preparePiCockpitLaunchDescriptor({
			conversationId: "p053-rpc-sim",
			projectId: "p053-rpc-sim-d0",
			workspacePath: ws,
			stateRootDir: stateDir,
			homeDir: fakeHome,
			dryRun: false,
			dataClassFloor: "D0",
			requireZdrForPrivate: true,
			executorMode: "live_pi_commandcode",
			mode: "rpc",
			enableCockpitNetworkAudit: true,
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			liveWorkerConfig: {
				experimentRunId: "p053-rpc-sim-01",
				iduHome,
				budgetLedgerPath: join(stateDir, "ledgers", "pi.json"),
				billingAuditLogPath: join(stateDir, "pi-billing-audit.jsonl"),
				confirmedAccount: "commandcode-sim-account",
				confirmedTariffAtUtc: "2026-12-14T16:00:00.000Z",
				confirmedTariffEvidence: "offline simulated transport and external quota fixture",
				baselineRemaining5hPct: 100,
				baselineRemainingWeeklyPct: 97,
				perTurnMaxGrossTokens: 400_000,
				perTurnMaxNewTokens: 80_000,
				perTurnMaxTurnEndEvents: 22,
				perTurnMaxWallClockMs: 150_000,
				totalMaxProcesses: 2,
				totalMaxGrossTokens: 800_000,
				totalMaxNewTokens: 160_000,
				totalMaxTurnEndEvents: 44,
				totalMaxWallClockMs: 300_000,
				commandCodeMax5hPp: 5,
				commandCodeMaxWeeklyPp: 2,
				reserve5hPct: 20,
				reserveWeeklyPct: 25,
				executorPlan: ["pi", "codex"],
				controlPlaneQuotaDir: quotaDir,
				verifierMode: "p05.3-dispatch-d0",
				testOnlySimulatedTransport: {
					pi: { command: process.execPath, args: [piStub] },
					codex: { command: process.execPath, args: [codexStub] },
				},
				codex: {
					cliVersion: "0.177.4",
					confirmedAccount: "chatgpt-plus-sim-account",
					confirmedTariffAtUtc: "2026-12-14T16:00:00.000Z",
					confirmedTariffEvidence: "offline simulated Codex transport fixture",
					provider: "openai-codex",
					endpoint: "https://chatgpt.com/backend-api/codex/responses",
					model: "gpt-6.3-astra",
					effort: "medium",
					serviceTier: "fast",
					budgetLedgerPath: join(stateDir, "ledgers", "codex.json"),
					billingAuditLogPath: join(stateDir, "codex-billing-audit.jsonl"),
					max5hPp: 5,
					maxWeeklyPp: 2,
					reserve5hPct: 20,
					reserveWeeklyPct: 25,
				},
			},
		});

		const rpc = await runRpc(
			desc,
			[fixture.turn1, fixture.turn2, "/poda-status", "Attempt an unauthorized third turn"],
			25_000,
		);
		assert.equal(rpc.exitCode, 0, `cockpit exit=${rpc.exitCode} stderr=${rpc.stderrText.slice(-2000)}`);
		const history = loadConversationHistory(stateDir, "p053-rpc-sim");
		assert.equal(history.records.length, 2, `expected 2 turns; stderr=${rpc.stderrText.slice(-1500)}`);
		const [t1, t2] = history.records;
		assert.equal(t1.executionProvenance, "real_stock_executor");
		assert.equal(t1.route.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.equal(t1.route.selectedCandidateId, "pi-commandcode-deepseek-v4.1-flash");
		assert.equal(t1.verification.executed, true);
		assert.equal(t1.verification.verifiedPass, true);
		assert.equal(t2.executionProvenance, "real_stock_executor");
		assert.equal(t2.route.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.equal(t2.route.selectedCandidateId, "codex-gpt-6.3-astra-isolated");
		assert.equal(t2.route.sessionContinuityOutcome, "executor_switch");
		assert.equal(t2.route.reusedSessionId, null);
		assert.equal(t2.verification.executed, true);
		assert.equal(t2.verification.verifiedPass, true);

		const handoff = t2.route.crossExecutorHandoff;
		assert.ok(handoff, "Turn 2 must include CrossExecutorHandoffArtifact");
		assert.equal(handoff.transferAuthorized, true);
		assert.equal(handoff.coverage.complete, true);
		const categories = [
			"original_requirements",
			"accepted_decisions",
			"restrictions_and_policies",
			"changes_made",
			"verifications_run",
			"pending_tasks",
			"relevant_facts",
		].sort();
		assert.deepEqual([...handoff.coverage.requiredCategories].sort(), categories);
		assert.deepEqual([...handoff.coverage.presentCategories].sort(), categories);
		assert.deepEqual([...handoff.coverage.missingCategories], []);
		assert.match(handoff.originalRequirements.join("\n"), /Preserve items/);
		assert.match(handoff.originalRequirements.join("\n"), /manifest:/);
		assert.match(handoff.acceptedDecisions.join("\n"), /Turn 1: route=R1_SINGLE_EXECUTOR/);
		assert.match(handoff.restrictionsAndPolicies.join("\n"), /effectiveDataClass=D0/);
		assert.match(handoff.restrictionsAndPolicies.join("\n"), /targetHarness=codex/);
		assert.match(handoff.changesMade.join("\n"), /dispatch\.json/);
		assert.match(handoff.verificationsRun.join("\n"), /pass=true/);
		assert.ok(handoff.pendingTasks.length > 0);
		assert.ok(handoff.relevantFacts.length > 0);
		for (const header of [
			"ORIGINAL_REQUIREMENTS",
			"ACCEPTED_DECISIONS",
			"RESTRICTIONS_AND_POLICIES",
			"CHANGES_MADE",
			"VERIFICATIONS_RUN",
			"PENDING_TASKS",
			"RELEVANT_FACTS",
		]) {
			assert.ok(handoff.compactPromptBlock.includes(`## ${header}`), `handoff block missing ${header}`);
		}
		assert.ok(
			verifyP053Stage(2, JSON.parse(readFileSync(join(ws, "dispatch.json"), "utf8"))),
			"simulated Pi then Codex work should converge on the stage-2 fixture",
		);

		const opLoaded = loadOperationalState(stateDir, "p053-rpc-sim");
		assert.ok(opLoaded, "operational state must exist");
		const opState = opLoaded.state;
		assert.ok(opState, "operational state payload must exist");
		assert.equal(opState.turnCount, 2);
		const sessions = Object.values(opState.sessions);
		assert.equal(sessions.length, 2, "one native session per executor, never shared across harnesses");
		const harnesses = sessions.map((s) => s.identity.harness).sort();
		assert.deepEqual(harnesses, ["codex", "pi"]);
		const piSession = sessions.find((s) => s.identity.harness === "pi")!;
		const codexSession = sessions.find((s) => s.identity.harness === "codex")!;
		assert.notEqual(piSession.sessionId, codexSession.sessionId);
		assert.equal(piSession.nativeSessionId, "019a0000-0000-7000-8000-000000000001");
		assert.equal(codexSession.nativeSessionId, "019a0000-0000-7000-8000-000000000002");
		assert.equal(codexSession.identity.model, "gpt-6.3-astra");

		assert.equal(responder.auditLog.length, 4, "pre/post quota measurement per executor");
		const piAudits = responder.auditLog.filter((m) => m.executorHarness === "pi");
		const codexAudits = responder.auditLog.filter((m) => m.executorHarness === "codex");
		assert.equal(piAudits.length, 2);
		assert.equal(codexAudits.length, 2);
		assert.equal(piAudits[0]!.provenance.source, "external_commandcode_billing_gate");
		assert.equal(codexAudits[0]!.provenance.source, "external_codex_quota_source");
		assert.equal(codexAudits[0]!.provenance.transport, "control_plane_file_ipc");
		assert.equal(codexAudits[0]!.account, "chatgpt-plus-sim-account");
		assert.equal(responder.rejectedRequests.length, 0);
		assert.ok(existsSync(auditLogPath));
		const auditText = readFileSync(auditLogPath, "utf8");
		assert.doesNotMatch(auditText, /access_token|refresh_token|apiKey|Authorization|Bearer/i);

		// Codex audit must leave observed effort/tier null unless the provider stream/rollout proved it.
		const codexAuditFile = join(stateDir, "codex-billing-audit.jsonl");
		assert.ok(existsSync(codexAuditFile), "codex billing audit should exist");
		const codexAudit = JSON.parse(readFileSync(codexAuditFile, "utf8").trim().split("\n").at(-1)!);
		assert.equal(codexAudit.audit.codexCapsuleProfile, "isolated_codex_home");
		assert.equal(codexAudit.audit.requestedServiceTier, "fast");
		assert.equal(codexAudit.audit.observedServiceTier, null);
		assert.equal(codexAudit.resOk, true);

		const zero = verifyCockpitZeroGenerativeRequests(
			desc.spec.cockpitUiSessionDir,
			desc.spec.cockpitPiAgentDir,
			desc.spec.cockpitNetAuditLogPath,
		);
		assert.equal(zero.verifiedZeroCockpitInferences, true, JSON.stringify(zero.reasons));
		assert.equal(zero.networkAuditPreloadActive, true);
		assert.equal(zero.nativeAssistantMessages, 0);
		assert.equal(zero.providerUsageEvents, 0);
		assert.equal(zero.cockpitCredentialLeaks, 0);
		assert.equal(zero.blockedOutboundNetworkRequests, 0);
		assert.equal(zero.auditCoverageScope, "node_process_http_fetch_tls_net_not_os_firewall");
		assert.ok(
			rpc.events.some(
				(event) =>
					event.type === "extension_ui_request" &&
					typeof event.message === "string" &&
					event.message.includes("predefined executor plan has no authorized executor for turn 3"),
			),
			"a third turn must fail closed instead of extending the experimental schedule",
		);
		assert.equal(loadConversationHistory(stateDir, "p053-rpc-sim").records.length, 2);
	} finally {
		stopResponder?.();
		rmSync(root, { recursive: true, force: true });
	}
});
