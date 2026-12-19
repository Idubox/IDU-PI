import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertValidSecretRefs,
	buildPassiveCatalogSnapshot,
	computeCapabilityDefinitionHash,
	createCapabilityDescriptor,
	describeCapabilitiesBatch,
	formatCompactSignature,
	listCompactCapabilities,
	loadCatalogSnapshot,
	measureCatalogSurface,
	saveCatalogSnapshot,
	verifyCatalogSnapshotIntegrity,
	type CapabilityDescriptor,
	type CatalogProviderSpec,
} from "../src/capability-catalog.js";
import {
	buildSafeEnv,
	isSafeForPostDispatchRetry,
	LazyCapabilityPool,
	resolveSpawnCommand,
	type ProviderConnection,
} from "../src/capability-pool.js";

const LOCAL_TOOL_POLICY = {
	name: "local-git",
	egress: "local_only" as const,
	training: "deny" as const,
	retention: "zero" as const,
	policyVerified: true,
	effectiveEndpoint: null,
};

function makeSampleProvider(id = "git-local"): CatalogProviderSpec {
	return {
		providerId: id,
		kind: "local_cli",
		transport: "in_process",
		secretRefs: [],
		pinnedVersion: "2.46.0",
		spawnPolicy: "none",
		idleTimeoutMs: 60_000,
	};
}

test("3A.1 passive catalog builds deterministic hashes, compact signatures, and rejects plaintext secrets", () => {
	assert.throws(
		() => assertValidSecretRefs(["sk-live-secret123456"]),
		/symbolic env\/secret reference names only/,
	);
	assert.throws(
		() => assertValidSecretRefs(["GITHUB_TOKEN=ghp_1234567890abcdef"]),
		/symbolic env\/secret reference names only/,
	);

	const sig = formatCompactSignature({
		type: "object",
		properties: {
			path: { type: "string" },
			limit: { type: "integer", default: 50 },
			mode: { type: "string", enum: ["fast", "deep"] },
			filter: { type: "object" },
		},
		required: ["path"],
	});
	assert.equal(sig, "(path*:str, limit:int=50, mode:enum(fast|deep), filter:obj~)");

	const snap = buildPassiveCatalogSnapshot({
		generatedAt: "2026-12-13T00:00:00.000Z",
		providers: [makeSampleProvider("git-local")],
		capabilities: [
			{
				kind: "local_cli",
				providerId: "git-local",
				name: "status",
				pinnedVersion: "2.46.0",
				description: "Inspect repository git status.",
				routingHint: "Use first for dirty-tree or branch checks.",
				inputSchema: {
					type: "object",
					properties: { cwd: { type: "string" } },
					required: ["cwd"],
				},
				intent: "read",
				idempotent: true,
				endpointPolicy: LOCAL_TOOL_POLICY,
				declaredPermissions: {
					filesystem: "read_workspace",
					network: "none",
					subprocess: true,
				},
			},
		],
	});

	assert.equal(snap.capabilities.length, 1);
	const cap = snap.capabilities[0];
	assert.equal(cap.id, "git-local::status");
	assert.equal(cap.trustState, "pending_quarantine");
	// Declared vs enforced permissions stay explicitly separated.
	assert.equal(cap.enforced.osIsolationActive, false);
	assert.equal(cap.enforced.enforcedPermissions, null);
	// Routing hint does NOT alter definition hash.
	const hashWithoutHint = computeCapabilityDefinitionHash({
		id: cap.id,
		kind: cap.kind,
		providerId: cap.providerId,
		name: cap.name,
		pinnedVersion: cap.pinnedVersion,
		description: cap.description,
		inputSchema: cap.inputSchema,
		intent: cap.intent,
		idempotent: cap.idempotent,
		endpointPolicy: cap.endpointPolicy,
		declaredPermissions: cap.declaredPermissions,
	});
	assert.equal(cap.definitionHashSha256, hashWithoutHint);

	// Surface measurement keeps unknown tokens distinct from zero.
	const surface = measureCatalogSurface(snap.capabilities);
	assert.ok(surface.totalSerializedChars > 0);
	assert.equal(surface.totalEstimatedTokens, null);
	assert.equal(surface.unknownTokenCount, 1);

	// Compact listing + batch describe + disk persistence integrity.
	const listed = listCompactCapabilities(snap);
	assert.equal(listed.length, 1);
	assert.equal(listed[0].summary, "Use first for dirty-tree or branch checks.");

	const batch = describeCapabilitiesBatch(snap, ["git-local::status", "missing::tool"], 5);
	assert.equal(batch.returned.length, 1);
	assert.deepEqual(batch.missingIds, ["missing::tool"]);

	const dir = mkdtempSync(join(tmpdir(), "idu-cat-"));
	try {
		const file = join(dir, "catalog.json");
		saveCatalogSnapshot(file, snap);
		const reloaded = loadCatalogSnapshot(file);
		assert.equal(reloaded.catalogHashSha256, snap.catalogHashSha256);

		// Tampering invalidates snapshot integrity.
		reloaded.capabilities[0].description = "Tampered prose";
		assert.equal(verifyCatalogSnapshotIntegrity(reloaded).valid, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("3A.1 buildSafeEnv filters ambient API keys and resolveSpawnCommand handles Windows .cmd", () => {
	const { env, missingSecrets } = buildSafeEnv({
		secretRefs: ["MY_TOOL_TOKEN"],
		baseEnv: {
			PATH: "/usr/bin",
			ANTHROPIC_API_KEY: "sk-ant-should-not-leak",
			OPENROUTER_API_KEY: "sk-or-should-not-leak",
			MY_TOOL_TOKEN: "scoped-token-only",
		},
	});
	assert.deepEqual(missingSecrets, []);
	assert.equal(env.PATH, "/usr/bin");
	assert.equal(env.MY_TOOL_TOKEN, "scoped-token-only");
	assert.equal(env.ANTHROPIC_API_KEY, undefined);
	assert.equal(env.OPENROUTER_API_KEY, undefined);

	assert.equal(resolveSpawnCommand("npx", "win32"), "npx.cmd");
	assert.equal(resolveSpawnCommand("npx", "linux"), "npx");
	assert.equal(resolveSpawnCommand("node", "win32"), "node");
});

test("3A.1 LazyCapabilityPool enforces no-auto-retry on non-idempotent/write calls and supports TOCTOU gate", async () => {
	const spec: CatalogProviderSpec = {
		providerId: "mock-mcp",
		kind: "mcp_tool",
		transport: "stdio",
		command: "node",
		args: ["mock.js"],
		secretRefs: [],
		pinnedVersion: "1.0.0",
		spawnPolicy: "lazy",
		idleTimeoutMs: 5_000,
	};

	const writeCap: CapabilityDescriptor = createCapabilityDescriptor({
		kind: "mcp_tool",
		providerId: "mock-mcp",
		name: "deploy_release",
		pinnedVersion: "1.0.0",
		description: "Deploy release artifact.",
		inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
		intent: "write",
		idempotent: false,
		endpointPolicy: LOCAL_TOOL_POLICY,
		declaredPermissions: { filesystem: "none", network: "remote_declared", subprocess: false },
		trustState: "approved",
	});
	const readCap: CapabilityDescriptor = createCapabilityDescriptor({
		kind: "mcp_tool",
		providerId: "mock-mcp",
		name: "get_status",
		pinnedVersion: "1.0.0",
		description: "Read current status.",
		inputSchema: { type: "object", properties: {} },
		intent: "read",
		idempotent: true,
		endpointPolicy: LOCAL_TOOL_POLICY,
		declaredPermissions: { filesystem: "none", network: "none", subprocess: false },
		trustState: "approved",
	});

	assert.equal(isSafeForPostDispatchRetry(writeCap), false);
	assert.equal(isSafeForPostDispatchRetry(readCap), true);

	let writeCalls = 0;
	let readCalls = 0;
	let now = 1_000;
	const pool = new LazyCapabilityPool({
		nowFn: () => now,
		connector: async (): Promise<ProviderConnection> => ({
			providerId: "mock-mcp",
			connectedAt: now,
			lastUsedAt: now,
			async invoke(name) {
				if (name === "deploy_release") {
					writeCalls += 1;
					throw new Error("EPIPE broken pipe after dispatch");
				}
				readCalls += 1;
				if (readCalls === 1) throw new Error("ECONNRESET transient");
				return { healthy: true };
			},
			async close() {},
		}),
	});

	// Write operation with uncertain post-dispatch failure MUST NOT retry!
	const writeRes = await pool.invoke({
		spec,
		capability: writeCap,
		args: { tag: "v1.0.0" },
	});
	assert.equal(writeRes.ok, false);
	assert.equal(writeRes.status, "unknown_outcome");
	assert.equal(writeRes.retrySafe, false);
	assert.equal(writeCalls, 1);

	// Verified read+idempotent operation MAY retry once on transient failure.
	const readRes = await pool.invoke({
		spec,
		capability: readCap,
		args: {},
	});
	assert.equal(readRes.ok, true);
	assert.equal(readRes.status, "executed");
	assert.equal(readCalls, 2);

	// TOCTOU verifier blocks execution when live descriptor drifts.
	const toctouRes = await pool.invoke({
		spec,
		capability: readCap,
		args: {},
		verifyLive: () => ({ allowed: false, reason: "SHA-256 drift detected" }),
	});
	assert.equal(toctouRes.ok, false);
	assert.equal(toctouRes.status, "toctou_blocked");
	assert.equal(toctouRes.retrySafe, false);

	// Idle eviction closes unused provider.
	now += 10_000;
	const evicted = await pool.evictIdle({ "mock-mcp": 5_000 });
	assert.deepEqual(evicted, ["mock-mcp"]);
	assert.deepEqual(pool.activeProviderIds(), []);
});
