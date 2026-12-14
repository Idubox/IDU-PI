import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { QuotaSnapshot } from "../src/types.js";
import { buildP053CrossExecutorPrepSpec } from "../src/poda/p05-2-continuity-prep.js";
import { writePiCockpitNetworkAuditPreload } from "../src/poda/pi-cockpit-runtime.js";
import {
	createControlPlaneQuotaReader,
	validateControlPlaneQuotaMeasurement,
} from "../src/poda/p05-3-control-plane.js";
import { createExternalControlPlaneQuotaResponder } from "../src/poda/p05-3-external-quota.js";
import {
	buildP053CodexCandidate,
	p053Fixture,
	P053DispatchVerifierAdapter,
	P053_SEMANTIC_HANDOFF_CATEGORIES,
	verifyP053Stage,
} from "../src/poda/p05-3-pilot.js";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeCmdcSnapshot(nowMs: number, remaining5h = 99.5): QuotaSnapshot {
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
					"5h": { remainingPercent: remaining5h, resetsAt: null, resetsInSeconds: 3600, windowSeconds: 18000 },
					week: { remainingPercent: 97, resetsAt: null, resetsInSeconds: 7200, windowSeconds: 604800 },
				},
			},
		},
		capturedAt: new Date(nowMs).toISOString(),
		stale: false,
		unknownReason: null,
	};
}

function makeCodexSnapshot(nowMs: number, remaining5h = 90): QuotaSnapshot {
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
						resetsAt: "2026-12-15T00:00:00.000Z",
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

test("P05.3: D0 dispatch checks reject unchanged, incomplete and regressed outputs", () => {
	const plan = buildP053CrossExecutorPrepSpec();
	assert.equal(plan.liveExecutionAuthorized, false);
	assert.equal(plan.handoffFlow.turn2.effort, "medium");
	assert.equal(plan.handoffFlow.turn2.serviceTier, "fast");
	const { input } = p053Fixture();
	const stage1 = { ...input, bins: ["C", "A", "D"] };
	const stage2 = { ...stage1, manifest: "C:2|A:5|D:3" };
	assert.equal(verifyP053Stage(1, input), false);
	assert.equal(verifyP053Stage(1, stage1), true);
	assert.equal(verifyP053Stage(2, stage1), false);
	assert.equal(verifyP053Stage(2, stage2), true);
	assert.equal(verifyP053Stage(2, { ...stage2, bins: ["A", "C", "D"] }), false);
	assert.equal(verifyP053Stage(2, { ...stage2, manifest: "C:2|D:3|A:5" }), false);
	assert.equal(verifyP053Stage(2, { ...stage2, items: [] }), false);
});

test("P05.3: Codex candidate and deterministic verifier reuse existing contracts", async () => {
	assert.deepEqual([...P053_SEMANTIC_HANDOFF_CATEGORIES], [
		"original_requirements",
		"accepted_decisions",
		"restrictions_and_policies",
		"changes_made",
		"verifications_run",
		"pending_tasks",
		"relevant_facts",
	]);
	const cand = buildP053CodexCandidate({ account: "chatgpt-plus-window" });
	assert.equal(cand.harness, "codex");
	assert.equal(cand.model, "gpt-6.3-astra");
	assert.equal(cand.routeClass, "R1_SINGLE_EXECUTOR");
	assert.equal(cand.capsuleIsolation, "stock_with_residuals");
	assert.equal(cand.privacy.effectiveAccount, "chatgpt-plus-window");
	assert.equal(cand.quality.sampleSize, 0);
	const dir = makeTempDir("p053-verifier-");
	try {
		const verifier = new P053DispatchVerifierAdapter({ workspacePath: dir });
		assert.equal(verifier.usesModelInference, false);
		const baseArgs = { routeClass: "R1_SINGLE_EXECUTOR" as const, changedFiles: [], summary: "s", dryRun: false };
		const { input } = p053Fixture();
		writeFileSync(join(dir, "dispatch.json"), JSON.stringify({ ...input, bins: ["C", "A", "D"] }), "utf8");
		const t1 = await verifier.verify({ ...baseArgs, taskId: "p053-turn-1" });
		assert.equal(t1.executed, true);
		assert.equal(t1.verifiedPass, true);
		const t2 = await verifier.verify({ ...baseArgs, taskId: "p053-turn-2" });
		assert.equal(t2.executed, true);
		assert.equal(t2.verifiedPass, false);
		const unknown = await verifier.verify({ ...baseArgs, taskId: "something-else" });
		assert.equal(unknown.executed, false);
		rmSync(join(dir, "dispatch.json"));
		const missing = await verifier.verify({ ...baseArgs, taskId: "p053-turn-1" });
		assert.equal(missing.executed, true);
		assert.equal(missing.verifiedPass, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P05.3: external control-plane quota reader serves fresh sanitized, bound measurements", async () => {
	const dir = makeTempDir("p053-cp-quota-ok-");
	const quotaDir = join(dir, "quota");
	const auditPath = join(dir, "audit.jsonl");
	const responder = createExternalControlPlaneQuotaResponder({
		dir: quotaDir,
		experimentRunId: "p053-run-1",
		accounts: { commandcode: "acct-pi", codex: "acct-codex" },
		sources: {
			commandcode: async () => makeCmdcSnapshot(Date.now()),
			codex: async () => makeCodexSnapshot(Date.now()),
		},
		auditLogPath: auditPath,
		pollIntervalMs: 10,
	});
	const stop = responder.start();
	try {
		const piReader = createControlPlaneQuotaReader({
			dir: quotaDir,
			experimentRunId: "p053-run-1",
			executorHarness: "pi",
			quotaHarness: "commandcode",
			account: "acct-pi",
			timeoutMs: 2000,
			pollIntervalMs: 10,
		});
		const piMeasurement = await piReader.readMeasurement();
		assert.equal(piMeasurement.ok, true);
		assert.equal(piMeasurement.executorHarness, "pi");
		assert.equal(piMeasurement.quotaHarness, "commandcode");
		assert.equal(piMeasurement.account, "acct-pi");
		assert.equal(piMeasurement.provenance.source, "external_commandcode_billing_gate");
		assert.equal(piMeasurement.provenance.transport, "control_plane_file_ipc");
		assert.equal(piMeasurement.provenance.sourceId, "cmdc");
		assert.equal(piMeasurement.snapshot.harness, "commandcode");
		assert.equal(piMeasurement.snapshot.meters.plan?.windows["5h"]?.remainingPercent, 99.5);
		const serialized = JSON.stringify(piMeasurement);
		assert.doesNotMatch(serialized, /access_token|refresh_token|apiKey|Authorization|Bearer/i);

		const codexSnap = await createControlPlaneQuotaReader({
			dir: quotaDir,
			experimentRunId: "p053-run-1",
			executorHarness: "codex",
			quotaHarness: "codex",
			account: "acct-codex",
			timeoutMs: 2000,
			pollIntervalMs: 10,
		}).readSnapshot();
		assert.equal(codexSnap.harness, "codex");
		assert.equal(codexSnap.meters.plan?.windows["5h"]?.remainingPercent, 90);
		assert.equal(responder.auditLog.length, 2);
		assert.equal(responder.rejectedRequests.length, 0);
		assert.ok(existsSync(auditPath));
		assert.equal(readFileSync(auditPath, "utf8").trim().split("\n").length, 2);
		assert.equal(readdirSync(join(quotaDir, "requests")).length, 0);
		assert.equal(readdirSync(join(quotaDir, "responses")).length, 0);
	} finally {
		stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P05.3: quota reader rejects stale, incompatible, unsanitized and missing measurements", async () => {
	const dir = makeTempDir("p053-cp-quota-reject-");
	try {
		const quotaDir = join(dir, "quota");
		const responder = createExternalControlPlaneQuotaResponder({
			dir: quotaDir,
			experimentRunId: "run-a",
			accounts: { commandcode: "acct-pi", codex: "acct-codex" },
			sources: {
				commandcode: async () => makeCmdcSnapshot(Date.now()),
				codex: async () => makeCodexSnapshot(Date.now()),
			},
		});
		const fresh = await (async () => {
			const stop = responder.start();
			try {
				return await createControlPlaneQuotaReader({
					dir: quotaDir,
					experimentRunId: "run-a",
					executorHarness: "codex",
					quotaHarness: "codex",
					account: "acct-codex",
					timeoutMs: 2000,
					pollIntervalMs: 10,
				}).readMeasurement();
			} finally {
				stop();
			}
		})();
		const nowMs = Date.now();
		const expectations = {
			requestId: fresh.requestId,
			experimentRunId: "run-a",
			executorHarness: "codex" as const,
			quotaHarness: "codex" as const,
			account: "acct-codex",
			requestedAtMs: Date.parse(fresh.capturedAt) - 10,
			nowMs,
		};
		const withCapturedAt = (iso: string) => ({
			...fresh,
			capturedAt: iso,
			snapshot: { ...fresh.snapshot, capturedAt: iso },
		});
		assert.doesNotThrow(() => validateControlPlaneQuotaMeasurement(fresh, expectations));
		assert.throws(
			() => validateControlPlaneQuotaMeasurement(withCapturedAt(new Date(nowMs - 120_000).toISOString()), expectations),
			/CONTROL_PLANE_QUOTA_(STALE|INCOMPATIBLE)/,
		);
		assert.throws(
			() => validateControlPlaneQuotaMeasurement({ ...fresh, account: "other" }, expectations),
			/CONTROL_PLANE_QUOTA_INCOMPATIBLE/,
		);
		assert.throws(
			() => validateControlPlaneQuotaMeasurement({ ...fresh, experimentRunId: "run-b" }, expectations),
			/CONTROL_PLANE_QUOTA_INCOMPATIBLE/,
		);
		assert.throws(
			() =>
				validateControlPlaneQuotaMeasurement(
					{ ...fresh, snapshot: { ...fresh.snapshot, stale: true } },
					expectations,
				),
			/CONTROL_PLANE_QUOTA_STALE/,
		);
		assert.throws(
			() =>
				validateControlPlaneQuotaMeasurement(
					{ ...fresh, snapshot: { ...fresh.snapshot, unknownReason: "no quota" } },
					expectations,
				),
			/CONTROL_PLANE_QUOTA_UNAVAILABLE/,
		);
		assert.throws(
			() =>
				validateControlPlaneQuotaMeasurement(
					{ ...fresh, snapshot: { ...fresh.snapshot, access_token: "leak" } },
					expectations,
				),
			/CONTROL_PLANE_QUOTA_UNEXPECTED_FIELD/,
		);
		assert.throws(
			() =>
				validateControlPlaneQuotaMeasurement(
					{ ...fresh, provenance: { ...fresh.provenance, source: "untrusted" } },
					expectations,
				),
			/CONTROL_PLANE_QUOTA_INCOMPATIBLE/,
		);

		// Stale source snapshot is rejected by the external responder and never delivered.
		const staleDir = join(dir, "stale");
		const staleResponder = createExternalControlPlaneQuotaResponder({
			dir: staleDir,
			experimentRunId: "run-a",
			accounts: { codex: "acct-codex" },
			sources: { codex: async () => makeCodexSnapshot(Date.now() - 120_000) },
		});
		const stopStale = staleResponder.start();
		try {
			await assert.rejects(
				() =>
					createControlPlaneQuotaReader({
						dir: staleDir,
						experimentRunId: "run-a",
						executorHarness: "codex",
						quotaHarness: "codex",
						account: "acct-codex",
						timeoutMs: 2000,
						pollIntervalMs: 10,
					}).readSnapshot(),
				/CONTROL_PLANE_QUOTA_REJECTED: MEASUREMENT_STALE_OR_UNAVAILABLE/,
			);
		} finally {
			stopStale();
		}

		// Wrong account binding is rejected.
		const stop = responder.start();
		try {
			await assert.rejects(
				() =>
					createControlPlaneQuotaReader({
						dir: quotaDir,
						experimentRunId: "run-a",
						executorHarness: "codex",
						quotaHarness: "codex",
						account: "wrong-account",
						timeoutMs: 2000,
						pollIntervalMs: 10,
					}).readSnapshot(),
				/CONTROL_PLANE_QUOTA_REJECTED: REQUEST_ACCOUNT_MISMATCH/,
			);
			await assert.rejects(
				() =>
					createControlPlaneQuotaReader({
						dir: quotaDir,
						experimentRunId: "run-other",
						executorHarness: "codex",
						quotaHarness: "codex",
						account: "acct-codex",
						timeoutMs: 2000,
						pollIntervalMs: 10,
					}).readSnapshot(),
				/CONTROL_PLANE_QUOTA_REJECTED: REQUEST_RUN_MISMATCH/,
			);
		} finally {
			stop();
		}

		// Unsanitizable source snapshot (unexpected secret field) never reaches the cockpit.
		const badDir = join(dir, "bad");
		const badResponder = createExternalControlPlaneQuotaResponder({
			dir: badDir,
			experimentRunId: "run-a",
			accounts: { codex: "acct-codex" },
			sources: {
				codex: async () => ({ ...makeCodexSnapshot(Date.now()), access_token: "leak" }) as QuotaSnapshot,
			},
		});
		const stopBad = badResponder.start();
		try {
			await assert.rejects(
				() =>
					createControlPlaneQuotaReader({
						dir: badDir,
						experimentRunId: "run-a",
						executorHarness: "codex",
						quotaHarness: "codex",
						account: "acct-codex",
						timeoutMs: 2000,
						pollIntervalMs: 10,
					}).readSnapshot(),
				/CONTROL_PLANE_QUOTA_REJECTED: QUOTA_SNAPSHOT_UNSANITIZABLE/,
			);
		} finally {
			stopBad();
		}

		// No responder / missing measurement fails closed by timeout.
		await assert.rejects(
			() =>
				createControlPlaneQuotaReader({
					dir: join(dir, "absent"),
					experimentRunId: "run-a",
					executorHarness: "codex",
					quotaHarness: "codex",
					account: "acct-codex",
					timeoutMs: 80,
					pollIntervalMs: 10,
				}).readSnapshot(),
			/CONTROL_PLANE_QUOTA_TIMEOUT/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P05.3: cockpit network policy stays narrow - CommandCode billing allowed, Codex quota host still blocked", () => {
	const dir = makeTempDir("p053-net-policy-");
	try {
		const preloadPath = writePiCockpitNetworkAuditPreload(join(dir, "preload.mjs"));
		const logPath = join(dir, "net-audit.jsonl");
		const script = [
			'globalThis.fetch = async (input) => ({ ok: true, stubTarget: String(input) });',
			'const allowed = await fetch("https://api.commandcode.ai/v1/billing/credits");',
			'console.log("ALLOWED=" + allowed.ok);',
			'try {',
			'  await fetch("https://chatgpt.com/backend-api/wham/usage");',
			'  console.log("CODEX_NOT_BLOCKED");',
			'} catch (err) {',
			'  console.log("CODEX_BLOCKED=" + err.message.includes("COCKPIT_NETWORK_FORBIDDEN"));',
			'}',
		].join("\n");
		const res = spawnSync(process.execPath, ["--import", pathToFileURL(preloadPath).href, "--input-type=module", "-e", script], {
			encoding: "utf8",
			env: {
				...process.env,
				PODA_COCKPIT_NET_AUDIT_LOG: logPath,
				PODA_COCKPIT_NET_AUDIT_MODE: "live_allow_billing_get",
			},
		});
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, /ALLOWED=true/);
		assert.match(res.stdout, /CODEX_BLOCKED=true/);
		const entries = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; target?: string });
		assert.ok(entries.some((e) => e.type === "controller_billing_quota_probe" && e.target?.includes("api.commandcode.ai")));
		assert.ok(entries.some((e) => e.type === "blocked_cockpit_request" && e.target?.includes("chatgpt.com/backend-api/wham/usage")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
