import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPassiveCatalogSnapshot } from "../src/capability-catalog.js";
import { LazyCapabilityPool, type ProviderConnection } from "../src/capability-pool.js";
import {
	createDefaultControlPlaneAuthority,
	executeIduDo,
	IDU_DO_MCP_TOOL,
	resolveEffectiveControlPlanePolicy,
} from "../src/idu-do.js";
import { createHmacApprovalAuthority, McpSecurityCore } from "../src/mcp-security-core.js";
import { getActiveMcpTools, handleMcpMethod, TOOLS } from "../src/mcp-server.js";

const LOCAL_VERIFIED_ENDPOINT = {
	name: "local-cg",
	egress: "local_only" as const,
	training: "deny" as const,
	retention: "zero" as const,
	policyVerified: true,
	effectiveEndpoint: null,
};

function makeFixture() {
	const catalog = buildPassiveCatalogSnapshot({
		providers: [
			{
				providerId: "codegraph",
				kind: "mcp_tool",
				transport: "stdio",
				command: "node",
				args: ["mock.js"],
				secretRefs: [],
				pinnedVersion: "1.0.0",
				spawnPolicy: "lazy",
				idleTimeoutMs: 60_000,
			},
		],
		capabilities: [
			{
				kind: "mcp_tool",
				providerId: "codegraph",
				name: "explore",
				pinnedVersion: "1.0.0",
				description: "Explore symbol callers and callees.",
				routingHint: "Use to inspect code dependencies.",
				inputSchema: {
					type: "object",
					properties: { symbol: { type: "string" } },
					required: ["symbol"],
				},
				intent: "read",
				idempotent: true,
				endpointPolicy: LOCAL_VERIFIED_ENDPOINT,
				declaredPermissions: {
					filesystem: "read_workspace",
					network: "none",
					subprocess: false,
				},
			},
		],
	});

	const auth = createHmacApprovalAuthority({
		sharedSecret: "test-op-secret",
		storageProtectedOutOfBand: true,
	});
	const securityCore = new McpSecurityCore({ approvalAuthority: auth.authority });
	const cap = catalog.capabilities[0];
	securityCore.approveCapability({
		capability: cap,
		callerRole: "operator",
		proof: auth.sign({
			operatorId: "op-1",
			capabilityId: cap.id,
			definitionHashSha256: cap.definitionHashSha256,
			nonce: "n-1",
			issuedAt: "2026-12-13T00:00:00.000Z",
		}),
	});

	const pool = new LazyCapabilityPool({
		connector: async (): Promise<ProviderConnection> => ({
			providerId: "codegraph",
			connectedAt: 100,
			lastUsedAt: 100,
			async invoke(name, args) {
				return { tool: name, symbol: args.symbol, callers: ["main"] };
			},
			async close() {},
		}),
	});

	return { catalog, securityCore, pool, cap };
}

test("3A.3 control-plane authority refuses caller sensitivity downgrade, intent escalation, ZDR weakening, and control removal", () => {
	const authority = createDefaultControlPlaneAuthority({
		floorDataClass: "D2",
		maxAllowedIntent: "read",
		autoEscalateDataFloorFromQuery: false,
	});

	// Caller tries to downgrade D2 -> D0
	const downgrade = resolveEffectiveControlPlanePolicy(authority, {
		action: "discover",
		taskId: "t-1",
		requestedDataClass: "D0",
	});
	assert.equal(downgrade.allowed, false);
	assert.ok(downgrade.violations.some((v) => v.code === "PRIVACY_UNVERIFIED_POLICY"));

	// Caller tries to escalate read -> write
	const escalate = resolveEffectiveControlPlanePolicy(authority, {
		action: "invoke",
		taskId: "t-2",
		requestedIntent: "write",
	});
	assert.equal(escalate.allowed, false);
	assert.ok(escalate.violations.some((v) => v.code === "SECURITY_PERMISSION_MISMATCH"));

	// Caller tries to disable ZDR and drop mandatory control
	const weaken = resolveEffectiveControlPlanePolicy(authority, {
		action: "invoke",
		taskId: "t-3",
		requestedPolicy: {
			requireZdrForPrivate: false,
			mandatoryControls: [],
			maxMeteredSpendUsd: 5.0,
		},
	});
	assert.equal(weaken.allowed, false);
	assert.ok(weaken.violations.some((v) => v.code === "PRIVACY_ZDR_REQUIRED"));
	assert.ok(weaken.violations.some((v) => v.code === "SECURITY_MISSING_MANDATORY_CONTROL"));
	assert.ok(weaken.violations.some((v) => v.code === "BUDGET_METERED_EXCEEDED"));

	// Tightening IS allowed (D2 -> D3, lower metered cap)
	const tighten = resolveEffectiveControlPlanePolicy(authority, {
		action: "discover",
		taskId: "t-4",
		requestedDataClass: "D3",
		requestedPolicy: { maxMeteredSpendUsd: 0.1 },
	});
	assert.equal(tighten.allowed, true);
	assert.equal(tighten.effectiveDataClass, "D3");
	assert.equal(tighten.effectivePolicy.maxMeteredSpendUsd, 0.1);
});

test("3A.3 idu_do executes resolve_direct, retrieve, discover, invoke, and prepare_specialist (and blocks worker prepare_specialist)", async () => {
	const { catalog, securityCore, pool } = makeFixture();
	const authority = createDefaultControlPlaneAuthority({
		floorDataClass: "D1",
		maxAllowedIntent: "read",
		isWorker: false,
		autoEscalateDataFloorFromQuery: false,
	});

	// 1. resolve_direct (R0 without LLM)
	const directRes = await executeIduDo(
		{ action: "resolve_direct", taskId: "t-r0", query: "git status" },
		{
			authority,
			catalog,
			securityCore,
			directResolvers: [
				{
					id: "git-status",
					description: "Local git status check",
					intent: "read",
					idempotent: true,
					endpointPolicy: LOCAL_VERIFIED_ENDPOINT,
					matches: (q) => q.includes("git status"),
					execute: async () => ({ clean: true, branch: "feat/issue-795-stock-capsule" }),
				},
			],
		},
	);
	assert.equal(directRes.ok, true);
	assert.equal(directRes.status, "resolved_direct");
	assert.equal(directRes.telemetry.meteredCostUsd, 0);

	// 2. retrieve (verified read-only artifact)
	const retRes = await executeIduDo(
		{ action: "retrieve", taskId: "t-ret", query: "arch-map" },
		{
			authority,
			catalog,
			securityCore,
			verifiedArtifacts: [
				{
					artifactId: "arch-map",
					description: "Verified repository architecture map",
					sha256: "abc123",
					capturedAt: "2026-12-13T00:00:00.000Z",
					dataClass: "D1",
					content: { modules: ["routing-advisor", "worker-capsule"] },
				},
			],
		},
	);
	assert.equal(retRes.ok, true);
	assert.equal(retRes.status, "retrieved");

	// 3. discover (L0 deterministic lexical fallback)
	const discRes = await executeIduDo(
		{ action: "discover", taskId: "t-disc", query: "explore symbol callers" },
		{ authority, catalog, securityCore },
	);
	assert.equal(discRes.ok, true);
	assert.equal(discRes.status, "discovered");
	assert.equal(discRes.telemetry.classifierTierUsed, "L0_DETERMINISTIC");
	assert.equal(discRes.telemetry.scoreKind, "heuristic_score");

	// 4. invoke (approved capability + permission transparency)
	const invRes = await executeIduDo(
		{
			action: "invoke",
			taskId: "t-inv",
			capabilityId: "codegraph::explore",
			arguments: { symbol: "adviseRoute" },
		},
		{ authority, catalog, securityCore, pool },
	);
	assert.equal(invRes.ok, true);
	assert.equal(invRes.status, "executed");
	assert.equal(invRes.permissionTransparency?.runtimeBehaviorNotProvenByHash, true);
	assert.equal(invRes.permissionTransparency?.enforcedPermissions.osIsolationActive, false);

	// 5. prepare_specialist delegates to worker-capsule.ts (and blocks inside IDU_WORKER=true)
	const tmpHome = mkdtempSync(join(tmpdir(), "idu-do-cap-"));
	try {
		const prepRes = await executeIduDo(
			{
				action: "prepare_specialist",
				taskId: "t-spec",
				specialist: {
					harness: "codex",
					runId: "run-spec-1",
					homeDir: tmpHome,
					iduHome: join(tmpHome, ".idu"),
				},
			},
			{ authority, catalog, securityCore },
		);
		assert.equal(prepRes.ok, true);
		assert.equal(prepRes.status, "prepared");

		const workerBlocked = await executeIduDo(
			{
				action: "prepare_specialist",
				taskId: "t-spec-worker",
				specialist: {
					harness: "codex",
					runId: "run-spec-2",
					homeDir: tmpHome,
					iduHome: join(tmpHome, ".idu"),
				},
			},
			{ authority: { ...authority, isWorker: true }, catalog, securityCore },
		);
		assert.equal(workerBlocked.ok, false);
		assert.equal(workerBlocked.status, "blocked_authority");
	} finally {
		rmSync(tmpHome, { recursive: true, force: true });
	}
});

test("3A.3 MCP surface profiles support canonical (7 tools), canonical+idu_do (8 tools), and minimalist idu_do_only (1 tool substitution)", async () => {
	const prevProfile = process.env.IDU_MCP_PROFILE;
	const prevEnable = process.env.IDU_ENABLE_IDU_DO;
	const prevWorker = process.env.IDU_WORKER;
	try {
		delete process.env.IDU_MCP_PROFILE;
		delete process.env.IDU_ENABLE_IDU_DO;
		delete process.env.IDU_WORKER;

		// Canonical default: 7 tools, < 9000 chars, idu_do not listed or callable.
		const canonicalTools = getActiveMcpTools("canonical");
		assert.equal(canonicalTools.length, 7);
		assert.equal(canonicalTools, TOOLS);
		const canonicalChars = JSON.stringify(canonicalTools).length;
		assert.ok(canonicalChars < 9000, `canonical schema must be < 9000 chars, got ${canonicalChars}`);

		const blockedInCanonical = (await handleMcpMethod("tools/call", {
			name: "idu_do",
			arguments: { action: "discover" },
		})) as { isError: boolean };
		assert.equal(blockedInCanonical.isError, true);

		// Additive opt-in profile: canonical+idu_do (8 tools).
		process.env.IDU_MCP_PROFILE = "canonical+idu_do";
		const additiveListed = (await handleMcpMethod("tools/list", undefined)) as {
			tools: Array<{ name: string }>;
		};
		assert.equal(additiveListed.tools.length, 8);
		assert.ok(additiveListed.tools.some((t) => t.name === "idu_do"));

		// Minimalist substitution profile: idu_do_only (1 tool ONLY, canonical tools hidden & blocked!).
		process.env.IDU_MCP_PROFILE = "idu_do_only";
		const onlyListed = (await handleMcpMethod("tools/list", undefined)) as {
			tools: Array<{ name: string }>;
		};
		assert.deepEqual(
			onlyListed.tools.map((t) => t.name),
			["idu_do"],
		);
		const iduDoOnlyChars = JSON.stringify([IDU_DO_MCP_TOOL]).length;
		assert.ok(
			iduDoOnlyChars < canonicalChars / 4,
			`idu_do_only schema (${iduDoOnlyChars}) should be dramatically smaller than canonical (${canonicalChars})`,
		);

		const canonicalBlockedInOnly = (await handleMcpMethod("tools/call", {
			name: "idu_delegate",
			arguments: { action: "run", task: "x", profile: "explore-1" },
		})) as { isError: boolean };
		assert.equal(canonicalBlockedInOnly.isError, true);

		const iduDoWorks = (await handleMcpMethod("tools/call", {
			name: "idu_do",
			arguments: { action: "discover" },
		})) as { isError?: boolean; content: Array<{ text: string }> };
		assert.notEqual(iduDoWorks.isError, true);

		// Worker guard still hides everything even in idu_do_only profile!
		process.env.IDU_WORKER = "true";
		const workerListed = (await handleMcpMethod("tools/list", undefined)) as {
			tools: Array<{ name: string }>;
		};
		assert.deepEqual(workerListed.tools, []);
	} finally {
		if (prevProfile === undefined) delete process.env.IDU_MCP_PROFILE;
		else process.env.IDU_MCP_PROFILE = prevProfile;
		if (prevEnable === undefined) delete process.env.IDU_ENABLE_IDU_DO;
		else process.env.IDU_ENABLE_IDU_DO = prevEnable;
		if (prevWorker === undefined) delete process.env.IDU_WORKER;
		else process.env.IDU_WORKER = prevWorker;
	}
});
