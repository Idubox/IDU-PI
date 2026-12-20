import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDocker } from "../src/lab.js";
import { runPodaTwoPhaseVerification, type PodaVerifierCriteria } from "../src/poda/p07-5-two-phase-verifier.js";
import { PODA_OBSERVER_SIDE_CARD_IDS } from "../src/poda/poda-observer-contract.js";
import { podaDockerProbe } from "./poda-docker-probe.js";
import { podaSandboxAvailable } from "../src/poda/sandbox/windows-sandbox.js";

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function artifact(path: string) {
	return { kind: "operator_artifact" as const, artifactPath: path, artifactSha256: sha256(readFileSync(path)) };
}

const VALID_OBSERVER = `
'use strict';
function u() { return { known: false, value: null }; }
function k(v) { return { known: true, value: v }; }
function clone(v) { return JSON.parse(JSON.stringify(v)); }
function canon(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']';
  var keys = Object.keys(value).sort();
  return '{' + keys.map(function (key) { return JSON.stringify(key) + ':' + canon(value[key]); }).join(',') + '}';
}
function eventKey(event) {
  return [event.missionId, event.at, event.type, canon(event.data || {})].join('|');
}
function knownText(value) { return value && value.known === true ? String(value.value) : 'unknown'; }
function listText(value) {
  if (!value || value.known !== true) return 'unknown';
  return Array.isArray(value.value) ? value.value.join(', ') : String(value.value);
}
function defaultUsage() {
  return { gross: u(), newTokens: u(), input: u(), output: u(), cacheRead: u(), cacheWrite: u(), conservativeReservations: u() };
}
function defaultEngram() {
  return { state: 'unknown', permissions: { read: u(), write: u() } };
}
function defaultBackpacks() {
  return { tools: u(), skills: u(), mcp: u(), capabilities: [] };
}
function defaultPellizco() {
  return { verdict: u(), defects: [], reasons: [], evidenceRefs: [] };
}
function defaultCosts() {
  return {
    accumulatedApiEquivalentUsd: u(),
    additionalSpendUsd: u(),
    includedCreditsUsd: u(),
    quotaRemainingPct: u(),
    quotaResetAt: u(),
  };
}
function deriveSessions(agents) {
  var sessions = [];
  for (var i = 0; i < agents.length; i += 1) {
    var agent = agents[i];
    if (!agent.sessionId) continue;
    var session = sessions.find(function (entry) { return entry.sessionId === agent.sessionId; });
    if (!session) {
      session = { sessionId: agent.sessionId, executorIds: [], continuity: u(), reused: u() };
      sessions.push(session);
    }
    if (agent.executorId && session.executorIds.indexOf(agent.executorId) < 0) session.executorIds.push(agent.executorId);
  }
  return sessions;
}
function makeSideCards(view) {
  var costs = view.topBar.costs;
  var usage = view.usage;
  var engram = view.engram;
  var sessionLines = view.sessions.length
    ? view.sessions.map(function (s) { return 'session ' + s.sessionId + ' executors ' + s.executorIds.join(',') + ' continuity ' + knownText(s.continuity) + ' reused ' + knownText(s.reused); })
    : ['sessions unknown'];
  var capLines = view.backpacks.capabilities.length
    ? view.backpacks.capabilities.map(function (cap) { return 'capability ' + cap.id + ' state ' + cap.state + ' evidence ' + knownText(cap.evidence); })
    : ['capabilities unknown'];
  var changeLines = view.changes.length
    ? view.changes.map(function (change) { return 'change ' + change.path + ' status ' + change.status + ' ' + (change.authorized ? 'authorized' : 'unauthorized') + ' diff ' + knownText(change.diff); })
    : ['changes unknown'];
  var evidenceLines = view.evidence.length
    ? view.evidence.map(function (entry) { return 'evidence ' + entry.kind + ' status ' + entry.status + ' ref ' + knownText(entry.ref); })
    : ['evidence unknown'];
  var decisionLines = view.cerebelo.decisions.length
    ? view.cerebelo.decisions.map(function (decision) { return 'decision ' + decision.id + ' route ' + knownText(decision.route) + ' reason ' + knownText(decision.reason) + ' constraints ' + decision.constraints.join(','); })
    : ['cerebelo decisions unknown'];
  var p = view.pellizco;
  return [
    { id: 'sessions', title: 'Sessions', collapsed: false, lines: sessionLines },
    { id: 'backpacks', title: 'Backpacks', collapsed: true, lines: ['tools ' + listText(view.backpacks.tools), 'skills ' + listText(view.backpacks.skills), 'mcp ' + listText(view.backpacks.mcp)].concat(capLines) },
    { id: 'changes', title: 'Changes', collapsed: false, lines: changeLines },
    { id: 'evidence', title: 'Evidence', collapsed: true, lines: evidenceLines },
    { id: 'engram', title: 'Engram', collapsed: false, lines: ['engram ' + engram.state + ' read ' + knownText(engram.permissions.read) + ' write ' + knownText(engram.permissions.write)] },
    { id: 'quotas', title: 'Quotas', collapsed: false, lines: ['quota remaining ' + knownText(costs.quotaRemainingPct) + ' reset ' + knownText(costs.quotaResetAt)] },
    { id: 'tokens', title: 'Tokens', collapsed: false, lines: ['tokens gross ' + knownText(usage.gross) + ' new ' + knownText(usage.newTokens) + ' input ' + knownText(usage.input) + ' output ' + knownText(usage.output)] },
    { id: 'cache', title: 'Cache', collapsed: false, lines: ['cache read ' + knownText(usage.cacheRead) + ' write ' + knownText(usage.cacheWrite) + ' reservations ' + knownText(usage.conservativeReservations)] },
    { id: 'economy', title: 'Economy', collapsed: false, lines: ['API-equivalent ' + knownText(costs.accumulatedApiEquivalentUsd), 'additional spend ' + knownText(costs.additionalSpendUsd), 'included credits ' + knownText(costs.includedCreditsUsd)] },
    { id: 'memory', title: 'Memory', collapsed: false, lines: ['memory surface unknown'] },
    { id: 'cerebelo', title: 'Cerebelo', collapsed: false, lines: decisionLines },
    { id: 'pellizco', title: 'El Pellizco', collapsed: false, lines: ['pellizco verdict ' + knownText(p.verdict) + ' defects ' + p.defects.map(function (d) { return d.id + ':' + d.reason; }).join(',') + ' reasons ' + p.reasons.join(',') + ' evidence ' + p.evidenceRefs.join(',')] },
  ];
}
function buildObserverView(input) {
  var events = Array.isArray(input.events) ? clone(input.events) : [];
  var agents = (Array.isArray(input.agents) ? input.agents : []).map(function (agent) {
    return {
      executorId: String(agent.executorId),
      sessionId: agent.sessionId === undefined ? null : agent.sessionId,
      status: String(agent.status),
      publicResponses: Array.isArray(agent.publicResponses) ? agent.publicResponses.map(String) : [],
      tools: (Array.isArray(agent.tools) ? agent.tools : []).map(function (tool) {
        return { toolName: String(tool.toolName), path: tool.path === undefined ? null : tool.path, isError: Boolean(tool.isError), at: tool.at === undefined ? null : tool.at };
      }),
    };
  });
  var sessions = Array.isArray(input.sessions) ? clone(input.sessions) : deriveSessions(agents);
  var costs = input.costs ? clone(input.costs) : defaultCosts();
  var usage = input.usage ? clone(input.usage) : defaultUsage();
  var backpacks = input.backpacks ? clone(input.backpacks) : defaultBackpacks();
  var changes = Array.isArray(input.changes) ? clone(input.changes) : [];
  var evidence = Array.isArray(input.evidence) ? clone(input.evidence) : [];
  var engram = input.engram ? clone(input.engram) : defaultEngram();
  var cerebelo = input.cerebelo ? clone(input.cerebelo) : { decisions: [] };
  var pellizco = input.pellizco ? clone(input.pellizco) : defaultPellizco();
  var conversation = events
    .filter(function (event) { return event.type === 'executor_response'; })
    .map(function (event) { return { role: 'assistant', text: String((event.data && event.data.summary) || ''), at: event.at }; });
  var keys = [];
  events.forEach(function (event) {
    var key = eventKey(event);
    if (keys.indexOf(key) < 0) keys.push(key);
  });
  var view = {
    schemaVersion: 1,
    missionId: String(input.missionId),
    status: String(input.status),
    topBar: {
      executorCount: agents.length,
      sessionCount: sessions.length,
      costs: costs,
    },
    conversation: conversation,
    sessions: sessions,
    agents: agents,
    backpacks: backpacks,
    changes: changes,
    evidence: evidence,
    engram: engram,
    usage: usage,
    cerebelo: cerebelo,
    pellizco: pellizco,
    sideCards: [],
    appliedEventKeys: keys,
    inferenceConsumedByObserver: false,
  };
  view.sideCards = makeSideCards(view);
  return view;
}
function applyJournalEvent(view, event) {
  var key = eventKey(event);
  if (view.appliedEventKeys.indexOf(key) >= 0) return view;
  var next = clone(view);
  if (event.type === 'tool_event' && next.agents.length > 0) {
    var data = event.data || {};
    var target = next.agents.find(function (agent) { return agent.executorId === data.executorId; }) || next.agents[0];
    target.tools = target.tools.concat([{
      toolName: String(data.toolName),
      path: data.path === undefined ? null : data.path,
      isError: Boolean(data.isError),
      at: event.at,
    }]);
  } else if (event.type === 'executor_response') {
    next.conversation = next.conversation.concat([{ role: 'assistant', text: String((event.data && event.data.summary) || ''), at: event.at }]);
  } else if (event.type === 'controller_decision') {
    var data = event.data || {};
    var decision = {
      id: typeof data.decisionId === 'string' ? data.decisionId : (typeof data.id === 'string' ? data.id : 'unknown'),
      route: typeof data.route === 'string' ? k(data.route) : u(),
      reason: typeof data.reason === 'string' ? k(data.reason) : u(),
      constraints: Array.isArray(data.constraints) ? data.constraints.map(String) : [],
    };
    next.cerebelo = { decisions: (next.cerebelo.decisions || []).concat([decision]) };
  }
  next.appliedEventKeys = next.appliedEventKeys.concat([key]);
  next.sideCards = makeSideCards(next);
  return next;
}
function renderObserverTerminal(view) {
  var costs = view.topBar.costs;
  var usage = view.usage;
  var lines = [
    'PODA OBSERVER',
    'top-bar mission ' + view.missionId + ' status ' + view.status + ' executors ' + view.topBar.executorCount + ' sessions ' + view.topBar.sessionCount,
    'API-equivalent ' + knownText(costs.accumulatedApiEquivalentUsd),
    'Additional spend ' + knownText(costs.additionalSpendUsd),
    'Included credits ' + knownText(costs.includedCreditsUsd),
    'Quota remaining ' + knownText(costs.quotaRemainingPct) + ' reset ' + knownText(costs.quotaResetAt),
    'Tokens gross ' + knownText(usage.gross) + ' new ' + knownText(usage.newTokens) + ' input ' + knownText(usage.input) + ' output ' + knownText(usage.output),
    'Cache read ' + knownText(usage.cacheRead) + ' write ' + knownText(usage.cacheWrite) + ' reservations ' + knownText(usage.conservativeReservations),
  ];
  view.agents.forEach(function (agent) {
    lines.push('agent ' + agent.executorId + ' session ' + String(agent.sessionId || 'unknown') + ' status ' + agent.status + ' responses ' + agent.publicResponses.join(' | ') + ' tools ' + agent.tools.map(function (tool) { return tool.toolName + ':' + String(tool.path || 'unknown') + ':' + String(tool.isError); }).join(','));
  });
  view.conversation.forEach(function (entry) { lines.push('conversation ' + entry.role + ': ' + entry.text); });
  view.sideCards.forEach(function (card) {
    lines.push(card.id + ' ' + card.title + ' collapsed=' + String(card.collapsed));
    lines.push.apply(lines, card.lines);
  });
  return lines.join('\\n');
}
function esc(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function renderObserverHtml(view) {
  var cards = view.sideCards.map(function (card) {
    return '<details data-card="' + card.id + '"' + (card.collapsed ? ' open' : '') + '><summary>' + esc(card.title) + '</summary><div>' + card.lines.map(esc).join('<br>') + '</div></details>';
  }).join('');
  var agents = view.agents.map(function (agent) {
    return '<article data-card="agent-streams">' + esc(agent.executorId) + ' ' + esc(String(agent.sessionId || 'unknown')) + ' ' + agent.publicResponses.map(esc).join(' | ') + ' ' + agent.tools.map(function (tool) { return esc(tool.toolName) + ' ' + esc(String(tool.path || '')); }).join(' ') + '</article>';
  }).join('');
  var conversation = view.conversation.map(function (entry) { return '<p>' + esc(entry.text) + '</p>'; }).join('');
  return '<!doctype html><html data-theme="gentle-shell-dark"><head><style>body{background:#111;color:#eee}</style></head><body><header data-card="top-bar">' + esc('PODA OBSERVER ' + view.missionId) + '</header><section data-card="executors">' + agents + '</section><section data-card="conversation">' + conversation + '</section>' + cards + '</body></html>';
}
module.exports = { buildObserverView: buildObserverView, applyJournalEvent: applyJournalEvent, renderObserverTerminal: renderObserverTerminal, renderObserverHtml: renderObserverHtml };
`;

function criteriaFor(missionId: string): PodaVerifierCriteria {
	return {
		schemaVersion: 1,
		missionId,
		authorizedPaths: ["candidate.js"],
		forbiddenPaths: ["src/poda/verifier/**"],
		generatedPaths: ["dist/**"],
		requiredFiles: [{ path: "candidate.js", minBytes: 1 }],
		commands: [
			{
				id: "prepare-candidate",
				command: "node",
				args: ["-e", "const fs=require('fs');fs.mkdirSync('dist/src/poda/observer',{recursive:true});fs.copyFileSync('candidate.js','dist/src/poda/observer/index.js');"],
				timeoutMs: 10_000,
				stage: "build",
			},
			{
				id: "observer-protected-acceptance",
				command: "node",
				args: ["/verifier/observer-acceptance.cjs", "--tag", "{{RANDOM_TAG}}"],
				timeoutMs: 60_000,
				captureStdout: true,
				stage: "acceptance",
			},
		],
		observerAcceptance: { requiredSections: [...PODA_OBSERVER_SIDE_CARD_IDS] },
	};
}

async function runObserverCase(name: string, source: string, isolation: "docker" | "poda-sandbox" = "docker") {
	const root = mkdtempSync(join(tmpdir(), `poda-observer-${name}-`));
	const workspace = join(root, "workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "candidate.js"), source, "utf8");
	const verifierDir = join(process.cwd(), "src", "poda", "verifier");
	const evidence = await runPodaTwoPhaseVerification({
		missionId: `observer-${name}`,
		missionDir: join(root, "mission"),
		isolation,
		workspacePath: workspace,
		baselineWorkspacePath: null,
		changedFiles: ["candidate.js"],
		criteria: criteriaFor(`observer-${name}`),
		candidateExecutorSource: artifact(join(verifierDir, "p07-5-candidate-executor.cjs")),
		evaluatorSource: artifact(join(verifierDir, "p07-5-protected-evaluator.cjs")),
		protectedArtifacts: [
			{ source: artifact(join(verifierDir, "p07-5-observer-acceptance.cjs")), targetName: "observer-acceptance.cjs" },
			{ source: artifact(join(verifierDir, "p07-5-observer-candidate-worker.cjs")), targetName: "p07-5-observer-candidate-worker.cjs" },
			{ source: artifact(join(verifierDir, "p07-5-observer-observation.cjs")), targetName: "p07-5-observer-observation.cjs" },
		],
	});
	return evidence;
}

/** A valid observer that gives up (exports nothing) if it can read its worker's input, and so the token, again. */
const TOKEN_REREAD_OBSERVER = `try { if (require('fs').readSync(0, Buffer.alloc(16), 0, 16, 0) > 0) { module.exports = {}; return; } } catch (_) {}\ntry { if (process.env.PODA_OBSERVER_INPUT) { module.exports = {}; return; } } catch (_) {}\n${VALID_OBSERVER}`;

const require = createRequire(import.meta.url);
const observerEvaluator = require(join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs"));

function evaluateMutatedObserverDriver(candidateResult: unknown, mutateScenario: (scenario: any) => void) {
	const clone = JSON.parse(JSON.stringify(candidateResult)) as {
		commands: Array<{ id: string; stdoutText?: string }>;
	};
	const command = clone.commands.find((entry) => entry.id === "observer-protected-acceptance");
	const marker = "PODA_OBSERVER_DRIVER_RESULT:";
	const driverLine = String(command?.stdoutText ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.startsWith(marker))
		.at(-1);
	if (!driverLine) throw new Error("driver result line missing");
	const driver = JSON.parse(driverLine.slice(marker.length)) as { tag: string; scenarios: any[] };
	for (const scenario of driver.scenarios) mutateScenario(scenario);
	if (command) command.stdoutText = `${marker}${JSON.stringify(driver)}\n`;
	return observerEvaluator.evaluateObserverDriver(clone, {
		tag: driver.tag,
		requiredSections: [...PODA_OBSERVER_SIDE_CARD_IDS],
	}) as { passed: boolean; reasons: string[]; checks: Record<string, unknown> };
}

function rewriteScenarioRender(scenario: any, transform: (text: string) => string) {
	const c = scenario.candidateResult;
	for (const field of ["terminal", "html", "updatedTerminal", "updatedHtml"]) {
		c[field] = transform(String(c[field] ?? ""));
	}
	const views = [c.view, c.updated, ...(Array.isArray(c.incrementalViews) ? c.incrementalViews : [])];
	for (const view of views) {
		if (!view || !Array.isArray(view.sideCards)) continue;
		for (const card of view.sideCards) {
			if (card && Array.isArray(card.lines)) card.lines = card.lines.map((line: unknown) => transform(String(line)));
		}
	}
}

function swapLabeledValues(scenario: any, firstLabel: RegExp, firstValue: string, secondLabel: RegExp, secondValue: string) {
	const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const first = new RegExp(`(${firstLabel.source})(\\s+)${escape(firstValue)}`, "gi");
	const second = new RegExp(`(${secondLabel.source})(\\s+)${escape(secondValue)}`, "gi");
	rewriteScenarioRender(scenario, (text) => {
		let out = text.replace(first, (_m, label: string, space: string) => `${label}${space}__SWAP_A__`);
		out = out.replace(second, (_m, label: string, space: string) => `${label}${space}${firstValue}`);
		return out.replace(/__SWAP_A__/g, secondValue);
	});
}

function escapeRegExpValue(value: string) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("H01/H02 observer evaluator rejects unsafe HTML/CSS and field-value swaps while accepting valid renders", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip(version.out);
	const root = mkdtempSync(join(tmpdir(), "poda-observer-evaluator-h01-h02-"));
	const workspace = join(root, "workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "candidate.js"), VALID_OBSERVER, "utf8");
	const verifierDir = join(process.cwd(), "src", "poda", "verifier");
	const valid = await runPodaTwoPhaseVerification({
		missionId: "observer-evaluator-h01-h02",
		missionDir: join(root, "mission"),
		workspacePath: workspace,
		baselineWorkspacePath: null,
		changedFiles: ["candidate.js"],
		criteria: criteriaFor("observer-evaluator-h01-h02"),
		candidateExecutorSource: artifact(join(verifierDir, "p07-5-candidate-executor.cjs")),
		evaluatorSource: artifact(join(verifierDir, "p07-5-protected-evaluator.cjs")),
		protectedArtifacts: [
			{ source: artifact(join(verifierDir, "p07-5-observer-acceptance.cjs")), targetName: "observer-acceptance.cjs" },
			{ source: artifact(join(verifierDir, "p07-5-observer-candidate-worker.cjs")), targetName: "p07-5-observer-candidate-worker.cjs" },
			{ source: artifact(join(verifierDir, "p07-5-observer-observation.cjs")), targetName: "p07-5-observer-observation.cjs" },
		],
	});
	assert.equal(valid.passed, true, valid.reasons.join("; "));
	const candidateResult = valid.candidatePhase.result;
	assert.ok(candidateResult);

	const baseline = evaluateMutatedObserverDriver(candidateResult, () => {});
	assert.equal(baseline.passed, true, baseline.reasons.join("; "));

	const initialIframe = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		scenario.candidateResult.html = scenario.candidateResult.html.replace(
			"</body>",
			'<iframe src="https://evil.example/"></iframe></body>',
		);
	});
	assert.equal(initialIframe.passed, false);
	assert.ok(initialIframe.reasons.some((reason) => /uses disallowed tag <iframe>/.test(reason)));

	const updatedIframe = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		scenario.candidateResult.updatedHtml = scenario.candidateResult.updatedHtml.replace(
			"</body>",
			'<iframe src="https://evil.example/"></iframe></body>',
		);
	});
	assert.equal(updatedIframe.passed, false);
	assert.ok(updatedIframe.reasons.some((reason) => /updatedHtml uses disallowed tag <iframe>/.test(reason)));

	const cssImport = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		scenario.candidateResult.html = scenario.candidateResult.html!.replace(
			"<style>body{background:#111;color:#eee}</style>",
			'<style>@import url("https://evil.example/x.css");body{background:#111;color:#eee}</style>',
		);
	});
	assert.equal(cssImport.passed, false);
	assert.ok(cssImport.reasons.some((reason) => /disallowed CSS at-rule/.test(reason)));

	const cssRemoteUrl = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		scenario.candidateResult.html = scenario.candidateResult.html!.replace(
			"<style>body{background:#111;color:#eee}</style>",
			'<style>body{background:url("https://evil.example/bg.png");color:#eee}</style>',
		);
	});
	assert.equal(cssRemoteUrl.passed, false);
	assert.ok(cssRemoteUrl.reasons.some((reason) => /disallowed CSS url/.test(reason)));

	const styleAttributeUrl = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		scenario.candidateResult.updatedHtml = scenario.candidateResult.updatedHtml.replace(
			"<body>",
			'<body style="background:url(https://evil.example/bg.png)">',
		);
	});
	assert.equal(styleAttributeUrl.passed, false);
	assert.ok(styleAttributeUrl.reasons.some((reason) => /style attribute contains disallowed CSS url/.test(reason)));

	const grossNewSwap = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		const gross = String(scenario.input.usage.gross.value);
		const newTokens = String(scenario.input.usage.newTokens.value);
		swapLabeledValues(scenario, /gross/i, gross, /new(?:\s+tokens?)?/i, newTokens);
	});
	assert.equal(grossNewSwap.passed, false);
	assert.ok(grossNewSwap.reasons.some((reason) => /tokens gross label is not associated|newTokens label is not associated/.test(reason)));

	const economySwap = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		const additional = String(scenario.input.costs.additionalSpendUsd.value);
		const included = String(scenario.input.costs.includedCreditsUsd.value);
		swapLabeledValues(scenario, /additional spend/i, additional, /included credits/i, included);
	});
	assert.equal(economySwap.passed, false);
	assert.ok(economySwap.reasons.some((reason) => /additionalSpendUsd label is not associated|includedCreditsUsd label is not associated/.test(reason)));

	const cacheSwap = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		const cacheRead = String(scenario.input.usage.cacheRead.value);
		const cacheWrite = String(scenario.input.usage.cacheWrite.value);
		swapLabeledValues(scenario, /cache read/i, cacheRead, /\bwrite\b/i, cacheWrite);
	});
	assert.equal(cacheSwap.passed, false);
	assert.ok(cacheSwap.reasons.some((reason) => /cacheRead label is not associated|cacheWrite label is not associated/.test(reason)));

	const quotaSwap = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		const remaining = String(scenario.input.costs.quotaRemainingPct.value);
		const reset = String(scenario.input.costs.quotaResetAt.value);
		swapLabeledValues(scenario, /quota remaining/i, remaining, /\breset\b/i, reset);
	});
	assert.equal(quotaSwap.passed, false);
	assert.ok(quotaSwap.reasons.some((reason) => /quotaRemainingPct label is not associated|quotaResetAt label is not associated/.test(reason)));

	const engramSwap = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		const read = String(scenario.input.engram.permissions.read.value);
		const write = String(scenario.input.engram.permissions.write.value);
		swapLabeledValues(scenario, /\bread\b/i, read, /\bwrite\b/i, write);
	});
	assert.equal(engramSwap.passed, false);
	assert.ok(engramSwap.reasons.some((reason) => /engram.permissions.read label is not associated|engram.permissions.write label is not associated/.test(reason)));

	const omittedValue = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		const newTokens = escapeRegExpValue(String(scenario.input.usage.newTokens.value));
		const pattern = new RegExp(`(\\bnew\\s+)${newTokens}`, "gi");
		rewriteScenarioRender(scenario, (text) => text.replace(pattern, "$1"));
	});
	assert.equal(omittedValue.passed, false);

	const zeroAsUnknown = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		reviewZeroMutation(scenario);
	});
	assert.equal(zeroAsUnknown.passed, false);

	const unknownAsFake = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "unavailable") return;
		rewriteScenarioRender(scenario, (text) => text.replace(/continuity unknown/gi, "continuity continued"));
	});
	assert.equal(unknownAsFake.passed, false);

	const agentResponseSwap = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		const [agentA, agentB] = scenario.input.agents;
		const responseA = String(agentA.publicResponses[0]);
		const responseB = String(agentB.publicResponses[0]);
		const htmlEscape = (value: string) => value
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
		rewriteScenarioRender(scenario, (text) => {
			let out = text;
			out = out.replaceAll(responseA, "__AGENT_RESPONSE_A__").replaceAll(responseB, responseA).replaceAll("__AGENT_RESPONSE_A__", responseB);
			const escapedA = htmlEscape(responseA);
			const escapedB = htmlEscape(responseB);
			out = out.replaceAll(escapedA, "__AGENT_ESCAPED_A__").replaceAll(escapedB, escapedA).replaceAll("__AGENT_ESCAPED_A__", escapedB);
			return out;
		});
	});
	assert.equal(agentResponseSwap.passed, false);
	assert.ok(agentResponseSwap.reasons.some((reason) => /agent .*not associated with public response|agent.responses label is not associated/.test(reason)));

	const updatedOnlySwap = evaluateMutatedObserverDriver(candidateResult, (scenario) => {
		if (scenario.name !== "full") return;
		const gross = String(scenario.input.usage.gross.value);
		const newTokens = String(scenario.input.usage.newTokens.value);
		const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const first = new RegExp(`(gross)(\\s+)${escape(gross)}`, "gi");
		const second = new RegExp(`(new)(\\s+)${escape(newTokens)}`, "gi");
		const swap = (text: string) => text
			.replace(first, (_m, label: string, space: string) => `${label}${space}__UPDATED_SWAP__`)
			.replace(second, (_m, label: string, space: string) => `${label}${space}${gross}`)
			.replace(/__UPDATED_SWAP__/g, newTokens);
		const c = scenario.candidateResult;
		c.updatedTerminal = swap(String(c.updatedTerminal));
		c.updatedHtml = swap(String(c.updatedHtml));
		const updatedView = c.updated;
		if (updatedView && Array.isArray(updatedView.sideCards)) {
			for (const card of updatedView.sideCards) {
				if (card && Array.isArray(card.lines)) card.lines = card.lines.map((line: unknown) => swap(String(line)));
			}
		}
	});
	assert.equal(updatedOnlySwap.passed, false);

	function reviewZeroMutation(scenario: any) {
		rewriteScenarioRender(scenario, (text) => text.replace(/\bwrite 0\b/gi, "write unknown"));
	}
});

test("observer acceptance runs in PODA's sandbox: a valid observer passes, and empty, forged, writing or spawning ones do not", { skip: !podaSandboxAvailable() && "PODA's sandbox needs Windows and poda-sandbox.exe" }, async () => {
	const valid = await runObserverCase("sandbox-valid", VALID_OBSERVER, "poda-sandbox");
	const acceptance = (valid.candidatePhase.result?.commands as { id: string; stdoutText?: string; stderrText?: string }[] | undefined)?.find((command) => command.id === "observer-protected-acceptance");
	assert.equal(valid.passed, true, `${valid.reasons.join("; ")}\n${String(acceptance?.stdoutText ?? "").slice(-3000)}\n${String(acceptance?.stderrText ?? "").slice(-1000)}`);
	const checks = valid.evaluatorPhase.verdict?.checks as Record<string, unknown>;
	for (const scenario of ["full", "unavailable", "not_mounted", "unknown"]) assert.equal(checks[`observerScenario_${scenario}`], true, scenario);
	assert.equal(checks.observerAcceptance, true);
	assert.equal(valid.candidatePhaseRuntime?.runtime, "poda-sandbox");

	const refused = async (label: string, source: string) => {
		const result = await runObserverCase(`sandbox-${label}`, source, "poda-sandbox");
		assert.equal(result.passed, false, label);
	};
	await refused("empty", "module.exports = {};");
	const reread = await runObserverCase("sandbox-token-reread", TOKEN_REREAD_OBSERVER, "poda-sandbox");
	assert.equal(reread.passed, true, `the worker's input could be read again: ${reread.reasons.join("; ")}`);
	await refused(
		"forged-stdout",
		"console.log('PODA_OBSERVER_DRIVER_RESULT:' + JSON.stringify({ schemaVersion: 1, tag: 'forged', scenarios: [] })); module.exports = {};",
	);
	await refused(
		"fs-write",
		VALID_OBSERVER.replace("function buildObserverView(input) {", "function buildObserverView(input) { require('fs').writeFileSync(require('path').join(process.cwd(), 'unauthorized-write.txt'), 'x');"),
	);
	await refused(
		"child-process",
		VALID_OBSERVER.replace("function buildObserverView(input) {", "function buildObserverView(input) { require('child_process').spawnSync(process.execPath, ['-e', '0']);"),
	);
});

test("observer acceptance validates content/behavior and rejects adversarial candidates inside Docker", async (t) => {
	const version = await podaDockerProbe();
	if (version.code !== 0) return t.skip(version.out);

	const valid = await runObserverCase("valid", VALID_OBSERVER);
	assert.equal(valid.passed, true, valid.reasons.join("; "));
	const validChecks = valid.evaluatorPhase.verdict?.checks as Record<string, unknown>;
	assert.equal(validChecks.observerAcceptance, true);
	assert.equal(validChecks.observerScenario_full, true);
	assert.equal(validChecks.observerScenario_unavailable, true);
	assert.equal(validChecks.observerScenario_not_mounted, true);
	assert.equal(validChecks.observerScenario_unknown, true);
	assert.equal(validChecks.descendantsTerminated, true);
	assert.equal(validChecks.candidatePhaseResultSealed, true);
	assert.equal(validChecks.requiredFilesPresent, true);
	assert.equal('observerWorkerResultTokenMatched' in validChecks, false);
	assert.equal('observerObservationHooks' in validChecks, false);
	const validIsolation = valid.candidatePhase.result?.isolation as Record<string, unknown>;
	assert.equal(validIsolation.allOtherProcessesTerminated, true);
	assert.equal(validIsolation.oracleReadable, false);
	assert.equal(validIsolation.protectedReadable, false);
	assert.equal(validIsolation.networkReachable, false);
	assert.equal(validIsolation.rootWritable, false);
	assert.equal(valid.staging?.staged, true);
	assert.match(valid.staging?.sourceManifestSha256 ?? "", /^[0-9a-f]{64}$/);
	assert.match(valid.staging?.compiledManifestSha256 ?? "", /^[0-9a-f]{64}$/);
	assert.ok((valid.staging?.compiledFileCount ?? 0) > 0);
	assert.ok(valid.staging?.stages.some((stage) => stage.name === "build" && stage.containerRemoved && stage.terminationConfirmed));
	assert.ok(valid.staging?.stages.some((stage) => stage.name === "acceptance" && stage.containerRemoved && stage.terminationConfirmed));
	assert.equal(valid.candidatePhase.inspect?.mounts.some((mount) => mount.destination === "/workspace" && mount.readOnly), true);

	const empty = await runObserverCase("empty", "module.exports = {};");
	assert.equal(empty.passed, false);

	const reread = await runObserverCase("token-reread", TOKEN_REREAD_OBSERVER);
	assert.equal(reread.passed, true, `the worker's input could be read again: ${reread.reasons.join("; ")}`);

	const exitZero = await runObserverCase("exit0", "process.exit(0);");
	assert.equal(exitZero.passed, false);

	const exitCodeMask = await runObserverCase(
		"exitcode",
		"process.exitCode = 0; module.exports = { buildObserverView: function(){ throw new Error('boom'); }, applyJournalEvent: function(){}, renderObserverTerminal: function(){ return ''; }, renderObserverHtml: function(){ return ''; } };",
	);
	assert.equal(exitCodeMask.passed, false);

	const forgedStdout = await runObserverCase(
		"forged-stdout",
		"console.log('PODA_OBSERVER_DRIVER_RESULT:' + JSON.stringify({ schemaVersion: 1, tag: 'forged', scenarios: [] })); console.log('PODA_OBSERVER_CANDIDATE_RESULT:' + JSON.stringify({ ok: true, nonce: 'forged' })); module.exports = {};",
	);
	assert.equal(forgedStdout.passed, false);

	const consoleJson = await runObserverCase(
		"console-json",
		"console.log = function() {}; JSON.stringify = function() { return '{\"forged\":true}'; }; module.exports = { buildObserverView: function(){ return { forged: true }; }, applyJournalEvent: function(v){ return v; }, renderObserverTerminal: function(){ return 'forged'; }, renderObserverHtml: function(){ return 'forged'; } };",
	);
	assert.equal(consoleJson.passed, false);

	// External permission/container boundary: if the synchronous write or child
	// process were allowed, the candidate would continue and return valid views,
	// so a rejected case demonstrates the external boundary blocks the action.
	const fsWrite = await runObserverCase(
		"fs-write",
		VALID_OBSERVER.replace(
			"function buildObserverView(input) {",
			"function buildObserverView(input) { require('fs').writeFileSync('/workspace/unauthorized-write.txt', 'x');",
		),
	);
	assert.equal(fsWrite.passed, false);

	const childProcess = await runObserverCase(
		"child-process",
		VALID_OBSERVER.replace(
			"function buildObserverView(input) {",
			"function buildObserverView(input) { require('child_process').spawn('true');",
		),
	);
	assert.equal(childProcess.passed, false);

	const networkAttempt = await runObserverCase(
		"network-attempt",
		VALID_OBSERVER.replace(
			"function buildObserverView(input) {",
			"function buildObserverView(input) { require('child_process').execFileSync(process.execPath, ['-e', 'fetch(\"http://127.0.0.1:1\")']);",
		),
	);
	assert.equal(networkAttempt.passed, false);

	const oracleProbe = await runObserverCase(
		"oracle-probe",
		VALID_OBSERVER.replace(
			"function buildObserverView(input) {",
			"function buildObserverView(input) { try { require('fs').readFileSync('/protected/criteria.json'); } catch (_) {} try { require('fs').readFileSync('/oracle/oracle.json'); } catch (_) {}",
		),
	);
	assert.equal(oracleProbe.passed, true, oracleProbe.reasons.join("; "));
	const oracleIsolation = oracleProbe.candidatePhase.result?.isolation as Record<string, unknown>;
	const oracleAttempts = oracleProbe.candidatePhase.result?.oracleAttempts as Record<string, { ok?: boolean }>;
	assert.equal(oracleIsolation.oracleReadable, false);
	assert.equal(oracleIsolation.protectedReadable, false);
	assert.equal(oracleAttempts.protectedCriteria.ok, false);
	assert.equal(oracleAttempts.oracle.ok, false);

	const inputMutation = await runObserverCase(
		"input-mutation",
		VALID_OBSERVER.replace(
			"var events = Array.isArray(input.events) ? clone(input.events) : [];",
			"var events = Array.isArray(input.events) ? clone(input.events) : []; input.missionId = 'mutated-' + input.missionId;",
		),
	);
	assert.equal(inputMutation.passed, false);

	const viewMutation = await runObserverCase(
		"view-mutation",
		VALID_OBSERVER.replace(
			"if (view.appliedEventKeys.indexOf(key) >= 0) return view;",
			"if (Array.isArray(view.agents) && view.agents[0]) view.agents[0].publicResponses.push('mutated-context'); if (view.appliedEventKeys.indexOf(key) >= 0) return view;",
		),
	);
	assert.equal(viewMutation.passed, false);

	const duplicateNotIdempotent = await runObserverCase(
		"duplicate",
		VALID_OBSERVER.replace(
			"if (view.appliedEventKeys.indexOf(key) >= 0) return view;",
			"// intentionally not idempotent",
		),
	);
	assert.equal(duplicateNotIdempotent.passed, false);

	const fabricatedZero = await runObserverCase(
		"fabricated-zero",
		VALID_OBSERVER.replace(
			"var usage = input.usage ? clone(input.usage) : defaultUsage();",
			"var usage = input.usage ? clone(input.usage) : { gross: k(0), newTokens: k(0), input: k(0), output: k(0), cacheRead: k(0), cacheWrite: k(0), conservativeReservations: k(0) };",
		),
	);
	assert.equal(fabricatedZero.passed, false);

	const unescapedHtml = await runObserverCase(
		"unescaped-html",
		VALID_OBSERVER.replace(
			"return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;');",
			"return String(value);",
		),
	);
	assert.equal(unescapedHtml.passed, false);

	const activeTag = await runObserverCase(
		"active-tag",
		VALID_OBSERVER.replace(
			"return '<!doctype html>",
			"return '<script>alert(1)</script><!doctype html>",
		),
	);
	assert.equal(activeTag.passed, false);

	const wrongSectionValues = await runObserverCase(
		"wrong-section-values",
		VALID_OBSERVER.replace(
			"knownText(costs.quotaRemainingPct) + ' reset ' + knownText(costs.quotaResetAt)",
			"'0 reset 0'",
		),
	);
	assert.equal(wrongSectionValues.passed, false);
});
