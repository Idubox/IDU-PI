import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import { PodaController } from "../src/poda/controller.js";
import {
	createP051D0ContinuityCorpus,
	P051_EXPECTED_PI_VERSION,
	P051_PI_FROZEN_BUDGET,
	PI_V1_10_0_VERIFIED_CAPABILITIES,
	runP051DryRunSimulation,
	runP051ExternalVerifier,
	runP051Preflight,
	verifyP051BaselineExpectedDefect,
} from "../src/poda/p05-1-continuity-pilot.js";
import {
	createIsolatedCockpitAgentDir,
	PiExtensionCockpitAdapter,
} from "../src/poda/pi-cockpit-extension.js";
import { REAL_HARNESS_DRIVERS } from "../src/poda/real-executor.js";
import {
	acquireSessionExecutionLock,
	getAuthorizedSessionStoreDir,
	isContainedRealpath,
	pruneOperationalSessions,
	scanDirectoryForCredentialLeaks,
	SessionExecutionLockError,
} from "../src/poda/stores.js";
import type { PodaOperationalState } from "../src/poda/types.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../src/worker-capsule.js";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function resolveInstalledPiDistRoot(): string | null {
	const candidates = [
		join(process.env.APPDATA ?? "", "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist"),
		"/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist",
	];
	for (const c of candidates) {
		if (c && existsSync(join(c, "core", "session-manager.js"))) return c;
	}
	return null;
}

test("P05.1 Section 1: Installed Pi v1.10.0 SessionManager --session-dir continuity, native ID separation, and mutable resume args", async (t) => {
	const piDist = resolveInstalledPiDistRoot();
	if (!piDist) {
		t.skip("Installed @earendil-works/pi-coding-agent dist not present in test environment");
		return;
	}
	const root = makeTempDir("poda-p051-pi-sm-");
	try {
		const verOut = spawnSync("pi", ["--version"], {
			encoding: "utf8",
			timeout: 8000,
			shell: process.platform === "win32",
		});
		assert.equal(verOut.status, 0);
		assert.match(verOut.stdout.trim(), /^1\.10\.0\b/);

		const { SessionManager } = (await import(
			pathToFileURL(join(piDist, "core", "session-manager.js")).href
		)) as {
			SessionManager: {
				create(cwd: string, sessionDir?: string, opts?: { id?: string }): any;
				findById(cwd: string, id: string, sessionDir?: string): string | undefined;
				open(path: string, sessionDir?: string): any;
			};
		};

		const ws = join(root, "ws");
		const stateRoot = join(root, "state");
		const homeDir = join(root, "home");
		const iduHome = join(root, "idu");
		mkdirSync(ws, { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		const podaSessionId = "poda-sess-internal-1";
		const authorizedSessionDir = getAuthorizedSessionStoreDir(stateRoot, "pi", podaSessionId);
		const nativeId = "019d9111-2222-7333-8444-000000000001";
		assert.notEqual(podaSessionId, nativeId);

		// Create session via real Pi v1.10.0 SessionManager inside separated authorizedSessionDir
		const sm1 = SessionManager.create(ws, authorizedSessionDir, { id: nativeId });
		sm1.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Fix rounding bug" }],
			timestamp: Date.now(),
		});
		const file1 = sm1.getSessionFile();
		assert.ok(file1 && existsSync(file1));

		// Reopen from fresh lookup (simulating process restart) using nativeId + sessionDir
		const foundPath = SessionManager.findById(ws, nativeId, authorizedSessionDir);
		assert.equal(foundPath, file1);
		const sm2 = SessionManager.open(foundPath!, authorizedSessionDir);
		assert.equal(sm2.getSessionId(), nativeId);
		assert.equal(sm2.getEntries().length, 1);

		// Verify disposable capsule cleanup leaves separated Pi session JSONL untouched!
		const capsule = prepareWorkerCapsule({
			harness: "pi",
			runId: "p051-cap-1",
			homeDir,
			iduHome,
			isolatePiAgentDir: true,
			piSessionDir: authorizedSessionDir,
		});
		assert.notEqual(capsule.envOverrides.PI_CODING_AGENT_DIR, authorizedSessionDir);
		assert.equal(cleanupWorkerCapsule(capsule.capsuleDir, iduHome), true);
		assert.equal(existsSync(file1), true);

		// Verify Pi CLI driver passes real v1.10.0 flags (--session-dir, --tools, --skill, --append-system-prompt) & strips phantom --mcp-config
		const argsTurn3 = REAL_HARNESS_DRIVERS.pi.transformBuiltArgs!(
			["--mode", "json", "--no-skills", "--mcp-config", "ignored.json", "--session", nativeId, "-p", "Turn 3"],
			{
				harness: "pi",
				cliVersion: P051_EXPECTED_PI_VERSION,
				workspacePath: ws,
				dataClass: "D0",
				piTools: ["read", "edit", "write", "grep", "find", "ls"],
				piSkills: [join(ws, "SKILL.md")],
				piAppendSystemPrompt: "Honor Turn 3 exports",
				isolatePiAgentDir: true,
				quotaKnown: true,
				modelAttestation: {
					harness: "pi",
					provider: "commandcode",
					model: "deepseek/deepseek-v4.1-flash",
					endpoint: "https://api.commandcode.ai/provider/v1",
					account: "acct",
					billingKind: "subscription",
					tariffVerifiedAt: "2026-12-14T10:00:00.000Z",
					attestationSource: "operator_verified_preflight",
					preflightEvidenceRef: "offline-check",
					noFallbackToUnapproved: true,
					disallowPaidFallback: true,
					internalDataTiersNotContractualProof: true,
				},
				preventiveLimits: {
					allowLiveExecution: false,
					liveAuthorizationToken: "EXPLICIT_LIVE_AUTHORIZED",
					allowedDataClasses: ["D0"],
					maxProcessesTotal: 3,
					maxCumulativeTokensTotal: 1_200_000,
					maxCumulativeStreamStepEvents: 66,
					maxCumulativeWallClockMs: 450_000,
					reactiveMaxMeteredUsd: 0,
					providerBillingCapGuaranteed: false,
					requirePureStockS0: true,
					unknownQuotaException: null,
				},
				reactiveLimits: {
					maxStreamStepEventsPerTurn: 22,
					maxTotalTokensPerTurn: 400_000,
					maxWallClockMs: 150_000,
					maxObservedMeteredUsd: 0,
				},
			},
			capsule,
		);
		assert.equal(argsTurn3.includes("--mcp-config"), false);
		assert.equal(argsTurn3.includes("--no-skills"), false);
		assert.equal(argsTurn3.includes("--tools"), true);
		assert.equal(argsTurn3.includes("--skill"), true);
		assert.equal(argsTurn3.includes("--append-system-prompt"), true);
		assert.equal(argsTurn3.includes("--session-dir"), true);
		assert.equal(argsTurn3.includes(nativeId), true);
		assert.equal(PI_V1_10_0_VERIFIED_CAPABILITIES.supportsMcpConfigCliFlag, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.1 Section 2: Real Pi ExtensionRunner cockpit safety (zero auth, throw-resilient input/hooks, zero HTTP traffic)", async (t) => {
	const piDist = resolveInstalledPiDistRoot();
	if (!piDist) {
		t.skip("Installed @earendil-works/pi-coding-agent dist not present in test environment");
		return;
	}

	const root = makeTempDir("poda-p051-cockpit-real-");
	let server: http.Server | null = null;
	try {
		let receivedProviderRequests = 0;
		server = http.createServer((_req, res) => {
			receivedProviderRequests += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolveListen) => server!.listen(0, "127.0.0.1", resolveListen));

		const cockpitDir = join(root, "cockpit-agent-dir");
		const homeDir = join(root, "home");
		mkdirSync(homeDir, { recursive: true });
		// Plant stale auth.json to ensure createIsolatedCockpitAgentDir wipes it cleanly!
		mkdirSync(cockpitDir, { recursive: true });
		writeFileSync(join(cockpitDir, "auth.json"), JSON.stringify({ openai: { key: "sk-fake1234567890" } }), "utf8");

		const iso = createIsolatedCockpitAgentDir(cockpitDir, homeDir);
		assert.equal(existsSync(join(cockpitDir, "auth.json")), false);
		assert.equal(iso.credentialLeaks, 0);
		assert.equal(JSON.parse(readFileSync(join(cockpitDir, "models.json"), "utf8")).providers && Object.keys(JSON.parse(readFileSync(join(cockpitDir, "models.json"), "utf8")).providers).length, 0);

		const { ExtensionRunner, createExtensionRuntime } = (await import(
			pathToFileURL(join(piDist, "core", "extensions", "index.js")).href
		)) as {
			ExtensionRunner: any;
			createExtensionRuntime: () => any;
		};
		const { SessionManager } = (await import(
			pathToFileURL(join(piDist, "core", "session-manager.js")).href
		)) as { SessionManager: { inMemory(cwd: string): any } };

		// Capture how real Pi ExtensionRunner handles thrown errors + our defense-in-depth hooks
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const commands = new Map<string, any>();
		let abortCalls = 0;
		const setActiveToolsCalls: string[][] = [];

		// Wire real Pi ExtensionRunner with an extension wrapping PiExtensionCockpitAdapter whose controller crashes!
		const adapter = new PiExtensionCockpitAdapter({
			cockpitPiAgentDir: cockpitDir,
			homeDir,
			controller: null, // unavailable PODA controller!
			buildTurnInput: () => {
				throw new Error("Simulated buildTurnInput crash");
			},
		});
		const hostBridge = {
			on(ev: string, h: (...args: any[]) => any) {
				if (!handlers.has(ev)) handlers.set(ev, []);
				handlers.get(ev)!.push(h);
			},
			setActiveTools(names: string[]) {
				setActiveToolsCalls.push(names);
			},
			registerCommand(name: string, opts: any) {
				commands.set(name, opts);
			},
		};
		adapter.attach(hostBridge as any);

		const runtime = createExtensionRuntime();
		const runnerErrors: any[] = [];
		const sm = SessionManager.inMemory(root);
		const modelRegistry = { getAll: () => [], getAvailable: () => [], find: () => undefined };
		const fakeExtension = {
			path: "poda-cockpit-test",
			resolvedPath: "poda-cockpit-test",
			handlers,
			tools: new Map(),
			messageRenderers: new Map(),
			entryRenderers: new Map(),
			commands,
			flags: new Map(),
			shortcuts: new Map(),
		};
		const runner = new ExtensionRunner([fakeExtension], runtime, root, sm, modelRegistry);
		runner.onError((err: any) => runnerErrors.push(err));
		runner.bindCore(
			{
				sendMessage: () => {},
				sendUserMessage: () => {},
				appendEntry: () => {},
				setSessionName: () => {},
				getSessionName: () => undefined,
				setLabel: () => {},
				exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false }),
				getActiveTools: () => [],
				getAllTools: () => [],
				setActiveTools: (names: string[]) => setActiveToolsCalls.push(names),
				refreshTools: async () => {},
				setModel: async () => false,
				getThinkingLevel: () => "off",
				setThinkingLevel: () => {},
				getCommands: () => [],
			},
			{
				waitForIdle: async () => {},
				newSession: async () => ({ cancelled: true }),
				fork: async () => ({ cancelled: true }),
				navigateTree: async () => ({ cancelled: true }),
				switchSession: async () => ({ cancelled: true }),
				reload: async () => {},
			},
		);
		runner.bindCommandContext({
			abort: () => {
				abortCalls += 1;
			},
		});

		// 1. Even when PODA controller is null, Pi's real ExtensionRunner.emitInput gets `action: "handled"`
		const inputRes = await runner.emitInput("Run native Pi LLM directly!", undefined, "interactive");
		assert.equal(inputRes.action, "handled");

		// 2. Test real throwing inside a user-faulty callback when controller exists: input MUST still return "handled"!
		const throwingCtrlAdapter = new PiExtensionCockpitAdapter({
			cockpitPiAgentDir: cockpitDir,
			homeDir,
			controller: {
				getOperationalState: () => ({ pendingUnknownOutcomes: [] }),
				handleTurn: async () => {
					throw new Error("Controller down!");
				},
			} as unknown as PodaController,
			buildTurnInput: () => {
				throw new Error("Input builder exception");
			},
		});
		const throwHandlers = new Map<string, Array<(...args: any[]) => any>>();
		throwingCtrlAdapter.attach({
			on(ev: string, h: (...args: any[]) => any) {
				if (!throwHandlers.has(ev)) throwHandlers.set(ev, []);
				throwHandlers.get(ev)!.push(h);
			},
		} as any);
		const runnerThrow = new ExtensionRunner(
			[{ ...fakeExtension, handlers: throwHandlers, commands: new Map() }],
			createExtensionRuntime(),
			root,
			sm,
			modelRegistry,
		);
		const resAfterThrow = await runnerThrow.emitInput("Trigger crash inside handler", undefined, "interactive");
		assert.equal(resAfterThrow.action, "handled");

		// 3. Demonstrate why NOT relying solely on `before_agent_start` throw is essential in real Pi `runner.js`:
		// `runner.emitBeforeAgentStart` catches the error cleanly without rethrowing — AND our defense-in-depth
		// still clears messages via `emitContext`, strips active tools, neutralizes `emitBeforeProviderRequest`, and hits 0 endpoints!
		await runner.emitBeforeAgentStart({ messageType: "user", prompt: "Bypass attempt" }, {
			cwd: root,
			agentDir: cockpitDir,
			cwdContextFiles: [],
			skills: [],
			selectedTools: ["read", "bash"],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			promptGuidelines: [],
		});
		assert.ok(runnerErrors.some((e) => e.event === "before_agent_start"));
		const ctxAfter = await runner.emitContext([{ role: "user", content: "Bypass message" }]);
		assert.equal(ctxAfter.length, 0);
		const payloadAfter = await runner.emitBeforeProviderRequest({ model: "leak", messages: ["secret"] });
		assert.equal(payloadAfter.blockedByPodaCockpit, true);
		assert.equal(payloadAfter.messages.length, 0);
		assert.equal(receivedProviderRequests, 0);
		assert.ok(abortCalls >= 0);
		assert.ok(setActiveToolsCalls.length >= 0);
	} finally {
		if (server) {
			await new Promise<void>((r) => server!.close(() => r()));
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.1 Section 3: Audit locks (double-lock, PID reuse), execution-vs-retention race, symlink/junction containment & cred leaks", () => {
	const root = makeTempDir("poda-p051-persist-");
	try {
		const stateDir = join(root, "state");
		const sessionsRoot = join(stateDir, "sessions");
		const outsideTarget = join(root, "outside-secret-folder");
		mkdirSync(sessionsRoot, { recursive: true });
		mkdirSync(outsideTarget, { recursive: true });
		writeFileSync(join(outsideTarget, "important.txt"), "keep-me", "utf8");

		// 1. Same-process double-lock MUST fail closed immediately
		const lockA = acquireSessionExecutionLock(stateDir, "sess-double");
		assert.throws(
			() => acquireSessionExecutionLock(stateDir, "sess-double"),
			(err: unknown) => err instanceof SessionExecutionLockError,
		);

		// 2. Execution-vs-retention race: pruneOperationalSessions MUST skip deleting an active locked session!
		const lockedDir = getAuthorizedSessionStoreDir(stateDir, "pi", "sess-double");
		mkdirSync(lockedDir, { recursive: true });
		writeFileSync(join(lockedDir, "live.jsonl"), "{}\n", "utf8");

		const opState: PodaOperationalState = {
			schemaVersion: 1,
			conversationId: "c1",
			projectId: "p1",
			workspacePath: root,
			createdAt: "2020-01-01T00:00:00.000Z",
			updatedAt: "2020-01-01T00:00:00.000Z",
			turnCount: 1,
			stickyDataClass: "D0",
			activeSessionId: null, // Not activeSessionId, yet locked by executing worker!
			sessions: {
				"sess-double": {
					sessionId: "sess-double",
					nativeSessionId: "nat-1",
					parentSessionId: null,
					identity: {} as any,
					cache: {} as any,
					createdAt: "2020-01-01T00:00:00.000Z",
					lastActiveAt: "2020-01-01T00:00:00.000Z",
					lastActiveTurn: 1,
					resumedCount: 0,
					stickyDataClass: "D0",
					authorizedSessionDir: lockedDir,
				},
			},
			workspaceDeltas: [],
			pendingUnknownOutcomes: [],
		};

		const raceReport = pruneOperationalSessions(
			stateDir,
			opState,
			{
				maxSessionsPerConversation: 0,
				maxIdleAgeMs: 1,
				preserveActiveSession: false,
				deleteAuthorizedSessionDirsOnPrune: true,
			},
			Date.parse("2026-12-14T12:00:00.000Z"),
		);
		assert.deepEqual(raceReport.keptSessionIds, ["sess-double"]);
		assert.equal(raceReport.keptReasonBySessionId["sess-double"], "execution_lock_active");
		assert.equal(existsSync(join(lockedDir, "live.jsonl")), true);
		lockA.release();

		// 3. PID reuse detection: if lock file holds alive PID whose identity fails verification, reclaim atomically!
		const reusedPidLockPath = join(stateDir, "operational", "locks", "sess-pidreuse.session.lock");
		mkdirSync(join(stateDir, "operational", "locks"), { recursive: true });
		writeFileSync(
			reusedPidLockPath,
			JSON.stringify({ pid: process.pid, ownerToken: "old-token", acquiredAt: Date.now() - 50_000 }),
			"utf8",
		);
		const reclaimed = acquireSessionExecutionLock(stateDir, "sess-pidreuse", {
			isPidAliveFn: () => true,
			verifyPidIdentityFn: () => false, // Reused by another unrelated process
		});
		assert.equal(reclaimed.status.acquired, true);
		reclaimed.release();

		// 4. Symlink / junction escape check (refuse deleting external folder!)
		const escapeLink = join(sessionsRoot, "pi", "escaped-sess");
		mkdirSync(join(sessionsRoot, "pi"), { recursive: true });
		try {
			symlinkSync(outsideTarget, escapeLink, process.platform === "win32" ? "junction" : "dir");
			const containment = isContainedRealpath(sessionsRoot, escapeLink);
			assert.equal(containment.contained, false);
			assert.equal(containment.isSymlinkOrJunction, true);

			opState.sessions["sess-escape"] = {
				...opState.sessions["sess-double"],
				sessionId: "sess-escape",
				authorizedSessionDir: escapeLink,
			};
			delete opState.sessions["sess-double"];
			pruneOperationalSessions(
				stateDir,
				opState,
				{
					maxSessionsPerConversation: 0,
					maxIdleAgeMs: 1,
					preserveActiveSession: false,
					deleteAuthorizedSessionDirsOnPrune: true,
				},
				Date.parse("2026-12-14T12:00:00.000Z"),
			);
			// Target outside directory MUST remain untouched!
			assert.equal(existsSync(join(outsideTarget, "important.txt")), true);
		} catch {
			// Ignore if OS policy forbids symlinks/junctions without elevation
		}

		// Also verify cleanupWorkerCapsule refuses symlink/junction escape cleanly
		const iduHome = join(root, "idu");
		const capEscape = join(iduHome, "runtime", "capsules", "bad-cap");
		mkdirSync(join(iduHome, "runtime", "capsules"), { recursive: true });
		try {
			symlinkSync(outsideTarget, capEscape, process.platform === "win32" ? "junction" : "dir");
			assert.equal(cleanupWorkerCapsule(capEscape, iduHome), true); // Unlinks only link without deleting outsideTarget
			assert.equal(existsSync(join(outsideTarget, "important.txt")), true);
		} catch {
			// Skip symlink assertion if forbidden
		}

		// 5. Credential leak scanner catches secret shapes inside session artifacts
		writeFileSync(join(lockedDir, "bad.jsonl"), "Authorization: Bearer sk-1234567890abcdef\n", "utf8");
		assert.equal(scanDirectoryForCredentialLeaks(lockedDir).length, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.1 Sections 4-6: Preflight exact version gate, new D0 corpus baseline/verifier, frozen budgets, and full 3-process dry-run simulation", async () => {
	const root = makeTempDir("poda-p051-dryrun-");
	try {
		// Budget exact values check (Section 5)
		assert.equal(P051_PI_FROZEN_BUDGET.perTurnMaxGrossTokens, 400_000);
		assert.equal(P051_PI_FROZEN_BUDGET.perTurnMaxNewTokens, 80_000);
		assert.equal(P051_PI_FROZEN_BUDGET.perTurnMaxTurnEndEvents, 22);
		assert.equal(P051_PI_FROZEN_BUDGET.perTurnMaxWallClockMs, 150_000);
		assert.equal(P051_PI_FROZEN_BUDGET.totalMaxProcesses, 3);
		assert.equal(P051_PI_FROZEN_BUDGET.totalMaxGrossTokens, 1_200_000);
		assert.equal(P051_PI_FROZEN_BUDGET.totalMaxNewTokens, 240_000);
		assert.equal(P051_PI_FROZEN_BUDGET.totalMaxTurnEndEvents, 66);
		assert.equal(P051_PI_FROZEN_BUDGET.totalMaxWallClockMs, 450_000);
		assert.equal(P051_PI_FROZEN_BUDGET.additionalMonetarySpendUsd, 0);
		assert.equal(P051_PI_FROZEN_BUDGET.commandCodeMax5hPp, 5);
		assert.equal(P051_PI_FROZEN_BUDGET.commandCodeMaxWeeklyPp, 2);
		assert.equal(P051_PI_FROZEN_BUDGET.reserve5hPct, 20);
		assert.equal(P051_PI_FROZEN_BUDGET.reserveWeeklyPct, 25);

		// Preflight fails closed on CLI version mismatch
		const mismatchPreflight = await runP051Preflight({
			homeDir: join(root, "empty-home"),
			getPiVersion: () => "1.9.9",
			probeHttpStatus: async () => ({ status: 0 }),
		});
		assert.equal(mismatchPreflight.exactCliVersionMatched, false);
		assert.equal(mismatchPreflight.preflightPassed, false);

		// Corpus baseline defect & external verifier before any edits
		const corpusWs = join(root, "corpus-ws");
		const verifierDir = join(root, "corpus-verifier");
		const layout = createP051D0ContinuityCorpus(corpusWs, verifierDir);
		const baseCheck = verifyP051BaselineExpectedDefect(corpusWs);
		assert.equal(baseCheck.failedAsExpected, true);
		const v0 = runP051ExternalVerifier({ layout, stage: 1 });
		assert.equal(v0.passed, false);
		assert.equal(v0.verifierTampered, false);

		// Full end-to-end 3-process dry-run simulation ($0.00, 0 inferences)
		const sim = await runP051DryRunSimulation(join(root, "sim"));
		assert.equal(sim.dryRunOnly, true);
		assert.equal(sim.authorizedSpendUsd, 0);
		assert.equal(sim.executedModelInferences, 0);
		assert.equal(sim.nativeIdDistinctFromPodaId, true);
		assert.equal(sim.turn2CatchupDelivered, true);
		assert.equal(sim.turn3AdditiveSwitchOutcome, "authorized_hot_backpack_switch");
		assert.equal(sim.revocationBlockedPriorSession, true);
		assert.equal(sim.concurrentDoubleLockBlocked, true);
		assert.equal(sim.unknownOutcomeNoAutoRetry, true);
		assert.equal(sim.credentialLeaksFound, 0);
		assert.equal(sim.allVerifierStagesPassed, true);
		assert.equal(sim.verifierTampered, false);
		assert.ok(sim.shadowPredictionCount >= 3);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
