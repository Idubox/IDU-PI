import test from "node:test";
import assert from "node:assert/strict";
import type { PodaProviderHealthView, PodaProviderTarget } from "../src/poda/survival/provider-health.js";
import type { PodaQuotaState } from "../src/poda/survival/quota-state.js";
import {
	decidePodaProviderRoute,
	PODA_DEFAULT_ROUTER_POLICY,
	podaMultiProviderContractSha256,
	relatePodaModels,
	validatePodaMultiProviderContract,
	type PodaAuthorizedDestination,
	type PodaDestinationStatus,
	type PodaMultiProviderContract,
	type PodaRouterInput,
} from "../src/poda/survival/provider-router.js";

const NOW = "2026-12-16T10:00:00.000Z";
const target = (provider: string, model = "deepseek/m1", effort: string | null = "off"): PodaProviderTarget => ({
	provider,
	account: `${provider}:1`,
	endpoint: `https://${provider}.invalid`,
	model,
	effort,
	harness: "pi",
});
const health = (status: PodaProviderHealthView["status"], tokensPerSecond: number | null, extra: Partial<PodaProviderHealthView> = {}): PodaProviderHealthView => ({
	status,
	admitsRequest: status !== "unavailable" && status !== "cooling_down",
	trial: false,
	retryAt: null,
	recentTokensPerSecond: tokensPerSecond,
	referenceTokensPerSecond: tokensPerSecond,
	speedDropPct: null,
	medianTimeToFirstTokenMs: null,
	failureRate: 0,
	usefulRequestsPerMinute: null,
	evidenceSamples: 5,
	lastSampleAt: NOW,
	reasons: [],
	...extra,
});
const destination = (id: string, extra: Partial<PodaAuthorizedDestination> = {}): PodaAuthorizedDestination => ({
	id,
	target: target(id),
	maxGrossTokens: 100_000,
	maxNewTokens: 50_000,
	maxAdditionalUsd: 0,
	maxDataClass: "D2",
	...extra,
});
const contractOf = (...destinations: PodaAuthorizedDestination[]): PodaMultiProviderContract => ({
	schemaVersion: 1,
	mode: "multi_provider",
	contractId: "c1",
	missionId: "m1",
	authorizationReference: "auth-1",
	destinations,
	maxGrossTokens: 200_000,
	maxNewTokens: 60_000,
	maxAdditionalUsd: 0,
	maxMigrations: 2,
	minSecondsBetweenMigrations: 600,
	relationOrder: ["same_model_verified_revision", "same_model_unverified_revision", "equivalent_model", "other_compatible_model"],
	effortMustMatch: false,
});
const status = (id: string, extra: Partial<PodaDestinationStatus> = {}): PodaDestinationStatus => ({
	destinationId: id,
	health: health("healthy", 200),
	quota: null,
	credentialReady: true,
	observedIdentity: null,
	capabilities: {
		tools: ["read", "write"],
		toolCallFormat: "openai",
		streaming: true,
		contextWindowTokens: 128_000,
		efforts: ["off", "high"],
		equivalentTo: [],
		historicalQuality: null,
	},
	expectedTokensPerSecond: null,
	spentGrossTokens: 0,
	spentNewTokens: 0,
	remainingWorkUsdEq: null,
	...extra,
});
const input = (contract: PodaMultiProviderContract | null, extra: Partial<PodaRouterInput> = {}): PodaRouterInput => ({
	missionId: "m1",
	now: NOW,
	current: target("a"),
	contract,
	authorizedContractSha256: contract && podaMultiProviderContractSha256(contract),
	trigger: "transient",
	requestedIdentity: { provider: "a", model: "deepseek/m1", revision: null },
	statuses: [status("b")],
	currentHealth: health("unavailable", 200),
	currentQuota: null,
	needs: {
		dataClass: "D1",
		requiredTools: ["read", "write"],
		toolCallFormat: "openai",
		needsStreaming: true,
		minContextTokens: 32_000,
		minQuality: 0.5,
		effort: "off",
		remainingOutputTokens: 20_000,
		rebuildNewTokens: 5000,
		nextUnitGrossTokens: 20_000,
		nextUnitNewTokens: 8000,
		deadlineAt: null,
	},
	spentGrossTokens: 10_000,
	spentNewTokens: 5000,
	migrations: [],
	policy: PODA_DEFAULT_ROUTER_POLICY,
	...extra,
});
const contract = contractOf(destination("a"), destination("b"));

test("without a contract the mission keeps one provider: it waits or stops, and never moves", () => {
	assert.equal(decidePodaProviderRoute(input(null)).action, "stop");
	const soon = decidePodaProviderRoute(input(null, { currentHealth: health("cooling_down", 200, { retryAt: "2026-12-16T10:05:00.000Z" }) }));
	assert.equal(soon.action, "wait");
	assert.equal(soon.waitUntil, "2026-12-16T10:05:00.000Z");
	assert.equal(decidePodaProviderRoute(input(null, { currentHealth: health("degraded", 50) })).action, "stay");
});

test("an internal rejection stops even when another provider is ready", () => {
	const decision = decidePodaProviderRoute(input(contract, { trigger: "internal_rejection" }));
	assert.equal(decision.action, "stop");
	assert.equal(decision.target, null);
});

test("a contract counts only with the digest that the operator authorized, for its mission and at $0", () => {
	const other = decidePodaProviderRoute(input(contract, { authorizedContractSha256: "0".repeat(64) }));
	assert.equal(other.action, "stop");
	assert.match(other.reasons.join("\n"), /not the one the operator authorized/);
	assert.equal(decidePodaProviderRoute(input(contract, { missionId: "m2" })).action, "stop");
	assert.notDeepEqual(validatePodaMultiProviderContract({ ...contract, maxAdditionalUsd: 1 }), []);
	assert.notDeepEqual(validatePodaMultiProviderContract(contractOf(destination("a"), destination("a"))), []);
	// The order of the fields is not part of the authorization; every value is.
	const { missionId, ...rest } = contract;
	assert.equal(podaMultiProviderContractSha256({ ...rest, missionId }), podaMultiProviderContractSha256(contract));
	assert.notEqual(podaMultiProviderContractSha256({ ...contract, maxMigrations: 3 }), podaMultiProviderContractSha256(contract));
});

test("a closed provider moves to the authorized one, and requested is not observed", () => {
	const decision = decidePodaProviderRoute(input(contract));
	assert.equal(decision.action, "migrate");
	assert.equal(decision.destinationId, "b");
	assert.equal(decision.relation, "same_model_unverified_revision");
	assert.equal(decision.observedIdentity, null);
	assert.equal(decision.requestedIdentity.provider, "a");
	assert.equal(decision.authority, "recommendation_only");
});

test("a revision is verified only when both sides were observed", () => {
	const relate = (from: string | null, to: string | null) =>
		relatePodaModels({
			from: { provider: "a", model: "deepseek/m1", revision: from },
			toModel: "m1",
			toObserved: { provider: "b", model: "m1", revision: to },
			equivalentTo: [],
		});
	assert.equal(relate("r1", "r1"), "same_model_verified_revision");
	assert.equal(relate(null, null), "same_model_unverified_revision");
	assert.equal(relate("r1", null), "same_model_unverified_revision");
});

test("each hard requirement refuses a destination with its own reason", () => {
	const base = status("b");
	const cases: [Partial<PodaDestinationStatus>, Partial<PodaAuthorizedDestination>, RegExp][] = [
		[{ credentialReady: false }, {}, /credential/],
		[{}, { maxDataClass: "D0" }, /may see D0/],
		[{ health: health("cooling_down", null) }, {}, /cooling_down/],
		[{ capabilities: { ...base.capabilities, tools: ["read"] } }, {}, /lacks tools: write/],
		[{ capabilities: { ...base.capabilities, toolCallFormat: "xml" } }, {}, /format is xml/],
		[{ capabilities: { ...base.capabilities, streaming: false } }, {}, /no streaming/],
		[{ capabilities: { ...base.capabilities, contextWindowTokens: null } }, {}, /context is unknown/],
		[{ capabilities: { ...base.capabilities, historicalQuality: 0.2 } }, {}, /quality is 0.2/],
		[{ quota: { admissible: false, reasons: ["5h: 3% left"], windows: [], confidence: "known" } as unknown as PodaQuotaState }, {}, /quota does not admit/],
		[{ spentNewTokens: 45_000 }, {}, /cap of this destination/],
		[{ capabilities: { ...base.capabilities, efforts: ["high"] } }, {}, /does not accept its authorized effort off/],
	];
	for (const [state, allowed, reason] of cases) {
		const own = contractOf(destination("a"), destination("b", allowed));
		const decision = decidePodaProviderRoute(input(own, { statuses: [status("b", state)] }));
		assert.equal(decision.action, "stop", String(reason));
		assert.match(decision.rejected[0]!.reasons.join("; "), reason);
	}
	assert.match(decidePodaProviderRoute(input(contract, { statuses: [] })).rejected[0]!.reasons[0]!, /unknown/);
	const spent = decidePodaProviderRoute(input(contract, { spentNewTokens: 55_000 }));
	assert.match(spent.rejected[0]!.reasons.join("; "), /budget of the mission/);
});

test("another reasoning effort does not block unless the mission says so", () => {
	const high = contractOf(destination("a"), destination("b", { target: target("b", "deepseek/m1", "high") }));
	const decision = decidePodaProviderRoute(input(high));
	assert.deepEqual([decision.action, decision.effort], ["migrate", { value: "high", changed: true }]);
	assert.equal(decidePodaProviderRoute(input({ ...high, effortMustMatch: true })).action, "stop");
});

test("a degraded provider is left only for a real gain, and not again at once", () => {
	const slow = { currentHealth: health("degraded", 50) };
	assert.equal(decidePodaProviderRoute(input(contract, slow)).action, "migrate");
	const similar = [status("b", { health: health("healthy", 60) })];
	assert.equal(decidePodaProviderRoute(input(contract, { ...slow, statuses: similar })).action, "stay");
	const unknown = [status("b", { health: health("unknown", null) })];
	assert.equal(decidePodaProviderRoute(input(contract, { ...slow, statuses: unknown })).action, "stay");
	const recent = decidePodaProviderRoute(input(contract, { ...slow, migrations: [{ at: "2026-12-16T09:55:00.000Z" }] }));
	assert.equal(recent.action, "stay");
	const used = [{ at: "2026-12-16T08:00:00.000Z" }, { at: "2026-12-16T09:00:00.000Z" }];
	assert.equal(decidePodaProviderRoute(input(contract, { migrations: used })).action, "stop");
});

test("the order of the contract decides between models, then known quota and health", () => {
	const three = contractOf(
		destination("a"),
		destination("b", { target: target("b", "other/m9") }),
		destination("c"),
		destination("d"),
	);
	const known = { admissible: true, confidence: "known", windows: [], reasons: [] } as unknown as PodaQuotaState;
	const statuses = [status("b", { health: health("healthy", 900) }), status("c"), status("d", { quota: known })];
	assert.equal(decidePodaProviderRoute(input(three, { statuses })).destinationId, "d");
	const reversed = { ...three, relationOrder: ["other_compatible_model", "same_model_unverified_revision"] as const };
	assert.equal(decidePodaProviderRoute(input(reversed, { statuses })).destinationId, "b");
});

test("a short Retry-After is cheaper than a migration, and an unknown quota is read again", () => {
	const soon = { currentHealth: health("cooling_down", 200, { retryAt: "2026-12-16T10:00:20.000Z" }) };
	assert.equal(decidePodaProviderRoute(input(contract, soon)).action, "wait");
	const later = { currentHealth: health("cooling_down", 200, { retryAt: "2026-12-16T10:05:00.000Z" }) };
	assert.equal(decidePodaProviderRoute(input(contract, later)).action, "migrate");
	const unknown = { admissible: false, windows: [{ id: "5h", state: "unknown", blocks: true, resetsAt: null }], confidence: "unknown", reasons: [] } as unknown as PodaQuotaState;
	const blind = decidePodaProviderRoute(input(contract, { currentHealth: health("healthy", 200), currentQuota: unknown }));
	assert.equal(blind.action, "stop");
	assert.match(blind.reasons.join(), /read it again/);
});

test("a spent account waits for its latest window, and only inside the deadline", () => {
	const quota = {
		admissible: false,
		windows: [{ id: "5h", state: "exhausted", blocks: true, resetsAt: "2026-12-16T10:20:00.000Z" }],
		confidence: "known",
		reasons: [],
	} as unknown as PodaQuotaState;
	const base = { currentHealth: health("healthy", 200), currentQuota: quota };
	assert.equal(decidePodaProviderRoute(input(null, base)).waitUntil, "2026-12-16T10:20:00.000Z");
	const needs = { ...input(null).needs, deadlineAt: "2026-12-16T10:21:00.000Z" };
	assert.equal(decidePodaProviderRoute(input(null, { ...base, needs })).action, "stop");
});

test("an unknown data class or time never opens a destination", () => {
	const contract = contractOf(destination("a"), destination("b", { maxDataClass: "D0" }));
	const { needs } = input(contract);
	for (const dataClass of [null, undefined, "D4"]) {
		const decision = decidePodaProviderRoute(input(contract, { needs: { ...needs, dataClass: dataClass as never } }));
		assert.equal(decision.action, "stop", String(dataClass));
	}
	const open = contractOf(destination("a"), destination("b"));
	assert.equal(decidePodaProviderRoute(input(open)).action, "migrate");
	for (const now of ["not a date", "0", "Dec 19, 10:29 AM", "2026-12-16T10:00:00"]) assert.equal(decidePodaProviderRoute(input(open, { now })).action, "stop", now);
	assert.equal(decidePodaProviderRoute(input(open, { needs: { ...needs, deadlineAt: "not a date" } })).action, "stop");
});

test("a revision observed for another model does not verify this one", () => {
	const from = { provider: "a", model: "lab/m1", revision: "r1" };
	const relate = (model: string) =>
		relatePodaModels({ from, toModel: "m1", toObserved: { provider: "b", model, revision: "r1" }, equivalentTo: [] });
	assert.equal(relate("other/m1"), "same_model_verified_revision");
	assert.equal(relate("other/m9"), "same_model_unverified_revision");
});
