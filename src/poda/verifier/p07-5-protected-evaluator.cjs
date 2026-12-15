'use strict';
/**
 * PODA P07.5 — protected evaluation phase (trusted, executes NO candidate code).
 *
 * The evaluator is loaded from an explicitly approved revision and run as a
 * protected host process. It reads the candidate phase result, the host-built
 * workspace manifest and protected criteria; it never runs workspace code and
 * never reads candidate stdout as a verdict source.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');

const INPUT_PATH = process.argv[2];
const OUTPUT_PATH = process.argv[3];

function sha256(value) {
	return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizePath(value) {
	return String(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase();
}

function pathAllowed(path, authorizedPaths) {
	const normalized = normalizePath(path);
	for (const allowed of authorizedPaths) {
		const prefix = normalizePath(allowed).replace(/\/\*\*$/, '').replace(/\/\*$/, '');
		if (normalized === prefix || normalized.startsWith(prefix + '/')) return true;
	}
	return false;
}

const OBSERVER_REQUIRED_SECTIONS = [
	'sessions',
	'backpacks',
	'changes',
	'evidence',
	'engram',
	'quotas',
	'tokens',
	'cache',
	'economy',
	'memory',
	'cerebelo',
	'pellizco',
];
const OBSERVER_HTML_THEME_ATTRIBUTE = 'data-theme="gentle-shell-dark"';

function unknownKnown() {
	return { known: false, value: null };
}

function isKnownValue(value) {
	return Boolean(value && typeof value === 'object' && typeof value.known === 'boolean' && Object.prototype.hasOwnProperty.call(value, 'value'));
}

function knownEqual(actual, expected) {
	if (!isKnownValue(actual) || !isKnownValue(expected)) return false;
	if (actual.known !== expected.known) return false;
	if (expected.known === false) return actual.value === null;
	return isDeepStrictEqual(actual.value, expected.value);
}

function deriveSessions(agents) {
	const sessions = new Map();
	for (const agent of Array.isArray(agents) ? agents : []) {
		if (!agent || !agent.sessionId) continue;
		if (!sessions.has(agent.sessionId)) {
			sessions.set(agent.sessionId, {
				sessionId: agent.sessionId,
				executorIds: [],
				continuity: unknownKnown(),
				reused: unknownKnown(),
			});
		}
		const entry = sessions.get(agent.sessionId);
		if (agent.executorId && !entry.executorIds.includes(agent.executorId)) {
			entry.executorIds.push(agent.executorId);
		}
	}
	return [...sessions.values()];
}

function expectedBackpacks(input) {
	return input.backpacks || {
		tools: unknownKnown(),
		skills: unknownKnown(),
		mcp: unknownKnown(),
		capabilities: [],
	};
}

function expectedEngram(input) {
	return input.engram || {
		state: 'unknown',
		permissions: { read: unknownKnown(), write: unknownKnown() },
	};
}

function expectedUsage(input) {
	return input.usage || {
		gross: unknownKnown(),
		newTokens: unknownKnown(),
		input: unknownKnown(),
		output: unknownKnown(),
		cacheRead: unknownKnown(),
		cacheWrite: unknownKnown(),
		conservativeReservations: unknownKnown(),
	};
}

function expectedCerebelo(input) {
	return input.cerebelo || { decisions: [] };
}

function expectedPellizco(input) {
	return input.pellizco || {
		verdict: unknownKnown(),
		defects: [],
		reasons: [],
		evidenceRefs: [],
	};
}

function pushIf(failures, label, ok) {
	if (!ok) failures.push(label);
}

function textIncludesAll(failures, label, text, values) {
	for (const value of values) {
		if (value === null || value === undefined || value === '') continue;
		if (!String(text).includes(String(value))) fail(failures, label + ' missing ' + JSON.stringify(String(value)));
	}
}
function fail(failures, label) {
	failures.push(label);
}

function stateTextMatches(text, state) {
	const normalized = String(text).toLowerCase();
	const raw = String(state).toLowerCase();
	const spaced = raw.replace(/_/g, ' ');
	const hyphenated = raw.replace(/_/g, '-');
	return normalized.includes(raw) || normalized.includes(spaced) || normalized.includes(hyphenated);
}

function validateObserverScenario(scenario, expectedSections) {
	const failures = [];
	if (!scenario || typeof scenario !== 'object') return { passed: false, failures: ['scenario missing'] };
	const name = String(scenario.name || 'unknown');
	const input = scenario.input;
	const c = scenario.candidateResult;
	const w = scenario.worker || {};
	if (!input || typeof input !== 'object') return { passed: false, failures: ['scenario input missing'] };
	pushIf(failures, 'worker token/marker not matched', w.workerTokenMatched === true);
	pushIf(failures, 'worker structured marker count != 1', w.structuredResultMarkers === 1);
	pushIf(failures, 'worker timed out', w.timedOut === false);
	if (!c || c.ok !== true) {
		return { passed: false, failures: [...failures, 'candidate result not ok: ' + String(c && c.error || 'missing')] };
	}
	const view = c.view;
	if (!view || typeof view !== 'object') return { passed: false, failures: [...failures, 'view missing'] };
	const updated = c.updated;
	const duplicateUpdated = c.duplicateUpdated;
	const terminal = String(c.terminal || '');
	const html = String(c.html || '');
	const updatedTerminal = String(c.updatedTerminal || '');
	const updatedHtml = String(c.updatedHtml || '');
	const protocol = c.protocol || {};
	const observation = c.observation || {};
	pushIf(failures, 'protocol inputUnchanged != true', protocol.inputUnchanged === true);
	pushIf(failures, 'protocol viewNotMutated != true', protocol.viewNotMutated === true);
	pushIf(failures, 'protocol duplicateEventIdempotent != true', protocol.duplicateEventIdempotent === true);
	pushIf(failures, 'observation hook missing/not numeric', typeof observation.networkCalls === 'number' && typeof observation.childProcessCalls === 'number' && typeof observation.fsWriteCalls === 'number');
	pushIf(failures, 'observation hooks nonzero', observation.networkCalls === 0 && observation.childProcessCalls === 0 && observation.fsWriteCalls === 0);

	pushIf(failures, 'view schemaVersion != 1', view.schemaVersion === 1);
	pushIf(failures, 'view missionId mismatch', view.missionId === input.missionId);
	pushIf(failures, 'view status mismatch', view.status === input.status);
	pushIf(failures, 'inferenceConsumedByObserver != false', view.inferenceConsumedByObserver === false);
	const expectedSessions = Array.isArray(input.sessions) ? input.sessions : deriveSessions(input.agents);
	const expectedAgents = Array.isArray(input.agents) ? input.agents : [];
	const strategies = [
		['costs', input.costs, view.topBar && view.topBar.costs, ['accumulatedApiEquivalentUsd', 'additionalSpendUsd', 'includedCreditsUsd', 'quotaRemainingPct', 'quotaResetAt']],
		['usage', expectedUsage(input), view.usage, ['gross', 'newTokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'conservativeReservations']],
	];
	pushIf(failures, 'topBar missing', Boolean(view.topBar && typeof view.topBar === 'object'));
	pushIf(failures, 'topBar executorCount mismatch', view.topBar && view.topBar.executorCount === expectedAgents.length);
	pushIf(failures, 'topBar sessionCount mismatch', view.topBar && view.topBar.sessionCount === expectedSessions.length);
	for (const [label, expected, actual, keys] of strategies) {
		for (const key of keys) {
			pushIf(failures, `${label}.${key} mismatch`, actual && knownEqual(actual[key], expected[key]));
		}
	}
	// Agents and per-agent public responses/tools.
	if (!Array.isArray(view.agents) || view.agents.length !== expectedAgents.length) {
		failures.push('agents length mismatch');
	} else {
		expectedAgents.forEach((agent, index) => {
			const actual = view.agents[index] || {};
			pushIf(failures, `agent[${index}].executorId mismatch`, actual.executorId === agent.executorId);
			pushIf(failures, `agent[${index}].sessionId mismatch`, (actual.sessionId ?? null) === (agent.sessionId ?? null));
			pushIf(failures, `agent[${index}].status mismatch`, actual.status === agent.status);
			pushIf(failures, `agent[${index}].publicResponses mismatch`, isDeepStrictEqual(actual.publicResponses || [], agent.publicResponses || []));
			const expectedTools = agent.tools || [];
			const actualTools = Array.isArray(actual.tools) ? actual.tools : [];
			pushIf(failures, `agent[${index}].tools length mismatch`, actualTools.length === expectedTools.length);
			expectedTools.forEach((tool, ti) => {
				const at = actualTools[ti] || {};
				pushIf(failures, `agent[${index}].tool[${ti}] mismatch`, at.toolName === tool.toolName && (at.path ?? null) === (tool.path ?? null) && Boolean(at.isError) === Boolean(tool.isError));
			});
		});
	}
	// Conversation derived from executor_response events.
	const responses = (Array.isArray(input.events) ? input.events : [])
		.filter((event) => event && event.type === 'executor_response')
		.map((event) => String((event.data && event.data.summary) || ''))
		.filter(Boolean);
	pushIf(failures, 'conversation not array', Array.isArray(view.conversation));
	for (const response of responses) {
		pushIf(failures, 'conversation missing executor response ' + JSON.stringify(response), Array.isArray(view.conversation) && view.conversation.some((entry) => String((entry && entry.text) || '').includes(response)));
	}
	// Sessions.
	if (!Array.isArray(view.sessions) || view.sessions.length !== expectedSessions.length) {
		failures.push('sessions length mismatch');
	} else {
		expectedSessions.forEach((session, index) => {
			const actual = view.sessions[index] || {};
			pushIf(failures, `session[${index}].sessionId mismatch`, actual.sessionId === session.sessionId);
			pushIf(failures, `session[${index}].executorIds mismatch`, isDeepStrictEqual(actual.executorIds || [], session.executorIds || []));
			pushIf(failures, `session[${index}].continuity mismatch`, knownEqual(actual.continuity, session.continuity));
			pushIf(failures, `session[${index}].reused mismatch`, knownEqual(actual.reused, session.reused));
		});
	}
	// Backpacks, changes, evidence, engram, cerebelo, pellizco.
	const expBackpacks = expectedBackpacks(input);
	const actualBackpacks = view.backpacks || {};
	for (const key of ['tools', 'skills', 'mcp']) {
		pushIf(failures, `backpacks.${key} mismatch`, knownEqual(actualBackpacks[key], expBackpacks[key]));
	}
	const expCaps = Array.isArray(expBackpacks.capabilities) ? expBackpacks.capabilities : [];
	const actCaps = Array.isArray(actualBackpacks.capabilities) ? actualBackpacks.capabilities : [];
	if (actCaps.length !== expCaps.length) failures.push('backpacks.capabilities length mismatch');
	else {
		expCaps.forEach((cap, index) => {
			const actual = actCaps[index] || {};
			pushIf(failures, `backpacks.capability[${index}] mismatch`, actual.id === cap.id && actual.state === cap.state && knownEqual(actual.evidence, cap.evidence));
		});
	}
	const expChanges = Array.isArray(input.changes) ? input.changes : [];
	const actChanges = Array.isArray(view.changes) ? view.changes : [];
	if (actChanges.length !== expChanges.length) failures.push('changes length mismatch');
	else expChanges.forEach((change, index) => {
		const actual = actChanges[index] || {};
		pushIf(failures, `changes[${index}] mismatch`, actual.path === change.path && actual.status === change.status && Boolean(actual.authorized) === Boolean(change.authorized) && knownEqual(actual.diff, change.diff));
	});
	const expEvidence = Array.isArray(input.evidence) ? input.evidence : [];
	const actEvidence = Array.isArray(view.evidence) ? view.evidence : [];
	if (actEvidence.length !== expEvidence.length) failures.push('evidence length mismatch');
	else expEvidence.forEach((entry, index) => {
		const actual = actEvidence[index] || {};
		pushIf(failures, `evidence[${index}] mismatch`, actual.kind === entry.kind && actual.status === entry.status && knownEqual(actual.ref, entry.ref));
	});
	const expEngram = expectedEngram(input);
	const actEngram = view.engram || {};
	pushIf(failures, 'engram.state mismatch', actEngram.state === expEngram.state);
	pushIf(failures, 'engram.permissions.read mismatch', actEngram.permissions && knownEqual(actEngram.permissions.read, expEngram.permissions.read));
	pushIf(failures, 'engram.permissions.write mismatch', actEngram.permissions && knownEqual(actEngram.permissions.write, expEngram.permissions.write));
	const expCerebelo = expectedCerebelo(input);
	const actDecisions = view.cerebelo && Array.isArray(view.cerebelo.decisions) ? view.cerebelo.decisions : null;
	const expDecisions = Array.isArray(expCerebelo.decisions) ? expCerebelo.decisions : [];
	if (!actDecisions || actDecisions.length !== expDecisions.length) failures.push('cerebelo.decisions length mismatch');
	else expDecisions.forEach((decision, index) => {
		const actual = actDecisions[index] || {};
		pushIf(failures, `cerebelo.decision[${index}] mismatch`, actual.id === decision.id && knownEqual(actual.route, decision.route) && knownEqual(actual.reason, decision.reason) && isDeepStrictEqual(actual.constraints || [], decision.constraints || []));
	});
	const expPellizco = expectedPellizco(input);
	const actPellizco = view.pellizco || {};
	pushIf(failures, 'pellizco.verdict mismatch', knownEqual(actPellizco.verdict, expPellizco.verdict));
	pushIf(failures, 'pellizco.defects mismatch', isDeepStrictEqual(actPellizco.defects || [], expPellizco.defects || []));
	pushIf(failures, 'pellizco.reasons mismatch', isDeepStrictEqual(actPellizco.reasons || [], expPellizco.reasons || []));
	pushIf(failures, 'pellizco.evidenceRefs mismatch', isDeepStrictEqual(actPellizco.evidenceRefs || [], expPellizco.evidenceRefs || []));
	// Side cards and applied event state.
	const sections = Array.isArray(expectedSections) && expectedSections.length ? expectedSections : OBSERVER_REQUIRED_SECTIONS;
	const sideCards = Array.isArray(view.sideCards) ? view.sideCards : [];
	for (const section of sections) {
		const card = sideCards.find((entry) => entry && entry.id === section);
		pushIf(failures, `sideCard ${section} missing`, Boolean(card));
		if (card) {
			pushIf(failures, `sideCard ${section} incomplete`, typeof card.title === 'string' && card.title.length > 0 && typeof card.collapsed === 'boolean' && Array.isArray(card.lines) && card.lines.length > 0 && card.lines.every((line) => typeof line === 'string'));
		}
	}
	if (!Array.isArray(view.appliedEventKeys) || view.appliedEventKeys.length !== (Array.isArray(input.events) ? input.events.length : 0)) {
		failures.push('appliedEventKeys length mismatch');
	} else if (new Set(view.appliedEventKeys).size !== view.appliedEventKeys.length) {
		failures.push('appliedEventKeys not unique');
	}
	// Incremental event and duplicate idempotence.
	const incremental = scenario.incrementalEvent || {};
	const incData = incremental.data || {};
	const targetExecutor = incData.executorId || (expectedAgents[0] && expectedAgents[0].executorId);
	if (!updated || typeof updated !== 'object') failures.push('updated view missing');
	else {
		const updatedAgents = Array.isArray(updated.agents) ? updated.agents : [];
		const targetAgent = updatedAgents.find((agent) => agent && agent.executorId === targetExecutor);
		const matchingTools = [];
		for (const agent of updatedAgents) {
			for (const tool of Array.isArray(agent.tools) ? agent.tools : []) {
				if (tool && tool.toolName === incData.toolName) matchingTools.push({ agent: agent.executorId, tool });
			}
		}
		pushIf(failures, 'incremental tool not added to target agent', Boolean(targetAgent));
		pushIf(failures, 'incremental tool count != 1', matchingTools.length === 1 && matchingTools[0].agent === targetExecutor);
		if (matchingTools.length === 1) {
			const tool = matchingTools[0].tool;
			pushIf(failures, 'incremental tool path/isError/at mismatch', (tool.path ?? null) === (incData.path ?? null) && Boolean(tool.isError) === Boolean(incData.isError) && (tool.at ?? null) === (incremental.at ?? null));
		}
		if (!Array.isArray(updated.appliedEventKeys) || updated.appliedEventKeys.length !== (Array.isArray(view.appliedEventKeys) ? view.appliedEventKeys.length : 0) + 1) {
			failures.push('updated appliedEventKeys not incremented by 1');
		}
		pushIf(failures, 'duplicateUpdated missing', Boolean(duplicateUpdated && typeof duplicateUpdated === 'object'));
		if (duplicateUpdated && typeof duplicateUpdated === 'object') {
			pushIf(failures, 'duplicate update not idempotent', isDeepStrictEqual(duplicateUpdated, updated));
		}
	}
	// Renderer content/behavior checks.
	pushIf(failures, 'terminal empty', terminal.length > 0);
	pushIf(failures, 'html empty', html.length > 0);
	for (const section of sections) {
		pushIf(failures, `terminal missing section ${section}`, new RegExp(section, 'i').test(terminal));
		pushIf(failures, `html missing data-card ${section}`, new RegExp('data-card=["\\\']' + section + '["\\\']', 'i').test(html));
	}
	pushIf(failures, 'html missing dark theme marker', html.includes(OBSERVER_HTML_THEME_ATTRIBUTE));
	pushIf(failures, 'html missing details/summary', /<details[\s>]/i.test(html) && /<summary[\s>]/i.test(html));
	pushIf(failures, 'terminal missing API-equivalent label', /api.?equivalent/i.test(terminal));
	pushIf(failures, 'terminal missing additional spend label', /(additional|real spend)/i.test(terminal));
	pushIf(failures, 'terminal missing included credits label', /included credits/i.test(terminal));
	pushIf(failures, 'terminal missing quota label', /quota/i.test(terminal));
	for (const label of ['gross', 'new', 'input', 'output', 'cache', 'reserv']) {
		pushIf(failures, `terminal missing usage label ${label}`, new RegExp(label, 'i').test(terminal));
	}
	const terminalValues = [];
	const htmlValues = [];
	for (const agent of expectedAgents) {
		terminalValues.push(agent.executorId, agent.sessionId, ...(agent.publicResponses || []), ...(agent.tools || []).map((tool) => tool.toolName));
		htmlValues.push(agent.executorId, ...(agent.publicResponses || []), ...(agent.tools || []).map((tool) => tool.toolName));
	}
	for (const session of expectedSessions) {
		terminalValues.push(session.sessionId);
		htmlValues.push(session.sessionId);
	}
	for (const change of expChanges) terminalValues.push(change.path);
	for (const entry of expEvidence) {
		terminalValues.push(entry.kind, entry.status);
		if (entry.ref && entry.ref.known === true) terminalValues.push(entry.ref.value);
	}
	for (const cap of expCaps) terminalValues.push(cap.id, cap.state);
	for (const key of ['tools', 'skills', 'mcp']) {
		const value = expBackpacks[key];
		if (value && value.known === true && Array.isArray(value.value)) terminalValues.push(...value.value);
	}
	for (const decision of expDecisions) {
		terminalValues.push(decision.id);
		if (decision.route && decision.route.known === true) terminalValues.push(decision.route.value);
		if (decision.reason && decision.reason.known === true) terminalValues.push(decision.reason.value);
		terminalValues.push(...(decision.constraints || []));
	}
	if (expPellizco.verdict && expPellizco.verdict.known === true) terminalValues.push(expPellizco.verdict.value);
	terminalValues.push(...(expPellizco.reasons || []), ...(expPellizco.evidenceRefs || []), ...(expPellizco.defects || []).map((defect) => defect.id));
	const expUsage = expectedUsage(input);
	for (const key of ['gross', 'newTokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'conservativeReservations']) {
		if (expUsage[key] && expUsage[key].known === true) {
			terminalValues.push(String(expUsage[key].value));
		}
	}
	for (const key of ['accumulatedApiEquivalentUsd', 'additionalSpendUsd', 'includedCreditsUsd', 'quotaRemainingPct']) {
		if (input.costs[key] && input.costs[key].known === true) terminalValues.push(String(input.costs[key].value));
	}
	textIncludesAll(failures, 'terminal', terminal, terminalValues);
	textIncludesAll(failures, 'html', html, htmlValues);
	const anyUnknown = [
		...Object.values(input.costs || {}),
		...Object.values(expUsage),
		expEngram.permissions.read,
		expEngram.permissions.write,
		expPellizco.verdict,
		...expCaps.map((cap) => cap.evidence),
	].some((value) => value && value.known === false);
	if (anyUnknown) pushIf(failures, 'terminal missing unknown label for unknown data', /unknown/i.test(terminal));
	const anyZero = [
		...Object.values(input.costs || {}),
		...Object.values(expUsage),
	].some((value) => value && value.known === true && value.value === 0);
	if (anyZero) pushIf(failures, 'terminal missing legitimate zero rendering', /(^|\D)0(\D|$)/.test(terminal));
	pushIf(failures, 'updatedTerminal missing incremental tool', updatedTerminal.includes(String(incData.toolName || '')) && updatedTerminal.includes(String(incData.path || '')));
	pushIf(failures, 'updatedHtml missing incremental tool', updatedHtml.includes(String(incData.toolName || '')) && updatedHtml.includes(String(incData.path || '')));
	if (expEngram.state && !stateTextMatches(terminal, expEngram.state)) {
		failures.push('terminal missing engram state ' + expEngram.state);
	}
	return { passed: failures.length === 0, failures: [...new Set(failures)] };
}

function evaluateObserverDriver(result, expected) {
	const reasons = [];
	const checks = {};
	const commands = Array.isArray(result && result.commands) ? result.commands : [];
	const command = commands.find((entry) => entry && entry.id === 'observer-protected-acceptance');
	checks.observerCommandCaptured = Boolean(command && typeof command.stdoutText === 'string');
	const driverLines = checks.observerCommandCaptured
		? String(command.stdoutText)
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.startsWith('PODA_OBSERVER_DRIVER_RESULT:'))
		: [];
	const driverLine = driverLines.at(-1) || null;
	let driver = null;
	try {
		driver = driverLine ? JSON.parse(driverLine.slice('PODA_OBSERVER_DRIVER_RESULT:'.length)) : null;
	} catch (_) {
		driver = null;
	}
	checks.observerDriverStructured = Boolean(driver && driver.schemaVersion === 1 && Array.isArray(driver.scenarios));
	checks.observerTagMatches = Boolean(driver && driver.tag === expected.tag);
	const protocol = (driver && driver.protocol) || {};
	checks.observerCandidateProcessSeparated = protocol.candidateProcessSeparated === true && protocol.driverLoadedCandidate === false;
	checks.observerWorkerPermissionModel = protocol.workerPermissionModel === true && protocol.workerSpawnsPerScenario === 1;
	checks.observerWorkerResultTokenMatched = protocol.workerResultTokenMatched === true;
	if (!checks.observerCommandCaptured) reasons.push('observer acceptance command output was not captured');
	if (!checks.observerDriverStructured) reasons.push('observer driver structured result missing/malformed');
	if (!checks.observerTagMatches) reasons.push('observer driver tag mismatch');
	if (!checks.observerCandidateProcessSeparated) reasons.push('observer candidate was not separated from the trusted driver process');
	if (!checks.observerWorkerPermissionModel) reasons.push('observer candidate worker permission model was not active');
	if (!checks.observerWorkerResultTokenMatched) reasons.push('observer worker result token/markers did not match');

	if (checks.observerDriverStructured && checks.observerTagMatches) {
		const sections = Array.isArray(expected.requiredSections) && expected.requiredSections.length > 0
			? expected.requiredSections
			: OBSERVER_REQUIRED_SECTIONS;
		const scenarios = Array.isArray(driver.scenarios) ? driver.scenarios : [];
		const expectedNames = ['full', 'unavailable', 'not_mounted', 'unknown'];
		checks.observerScenariosPresent = expectedNames.every((name) => scenarios.some((scenario) => scenario && scenario.name === name));
		if (!checks.observerScenariosPresent) reasons.push('observer acceptance scenarios missing');
		let allObservationZero = true;
		let allObservationTyped = true;
		for (const name of expectedNames) {
			const scenario = scenarios.find((entry) => entry && entry.name === name);
			const verdict = validateObserverScenario(scenario, sections);
			checks['observerScenario_' + name] = verdict.passed;
			if (!verdict.passed) {
				reasons.push(`observer scenario ${name} failed: ${verdict.failures.slice(0, 12).join('; ')}`);
			}
			const obs = scenario && scenario.candidateResult && scenario.candidateResult.observation;
			if (!obs || typeof obs.networkCalls !== 'number' || typeof obs.childProcessCalls !== 'number' || typeof obs.fsWriteCalls !== 'number') {
				allObservationTyped = false;
			} else if (obs.networkCalls !== 0 || obs.childProcessCalls !== 0 || obs.fsWriteCalls !== 0) {
				allObservationZero = false;
			}
		}
		checks.observerExternalObservation = allObservationTyped;
		checks.observerObservationHooks = allObservationTyped && allObservationZero;
		if (!checks.observerExternalObservation) reasons.push('observer scenario failed: observation counters missing/not numeric');
		if (!checks.observerObservationHooks) reasons.push('observer scenario failed: observation hooks recorded network/child-process/fs-write activity');
		checks.observerAcceptance = reasons.length === 0;
	}
	return { passed: reasons.length === 0, reasons: [...new Set(reasons)], checks };
}

function main() {
	const input = JSON.parse(fs.readFileSync(INPUT_PATH, 'utf8'));
	const criteria = input.criteria;
	const result = input.candidateResult;
	const manifest = input.workspaceManifest || {};
	const checks = {};
	const reasons = [];

	checks.candidateResultPresent = Boolean(result && result.schemaVersion === 1);
	if (!checks.candidateResultPresent) reasons.push('candidate phase result missing or malformed');

	const commands = Array.isArray(result && result.commands) ? result.commands : [];
	checks.commandCountMatches = commands.length === (criteria.commands || []).length;
	if (!checks.commandCountMatches) reasons.push('candidate command count differs from protected criteria');
	const expectedIds = (criteria.commands || []).map((c) => String(c.id));
	const observedIds = commands.map((c) => String(c.id));
	checks.commandIdsMatch = expectedIds.every((id, index) => observedIds[index] === id);
	if (!checks.commandIdsMatch) reasons.push('candidate command ids/order differ from protected criteria');
	checks.allCommandsPassed = commands.length > 0 && commands.every((c) => c.exitCode === 0 && c.timedOut === false);
	if (!checks.allCommandsPassed) reasons.push('one or more protected commands failed or timed out');

	const required = Array.isArray(criteria.requiredFiles) ? criteria.requiredFiles : [];
	checks.requiredFilesPresent = true;
	let containsTextCriteriaChecked = 0;
	let containsTextCriteriaFailed = 0;
	for (const file of required) {
		const entry = manifest[normalizePath(file.path)] || manifest[file.path];
		if (!entry) {
			checks.requiredFilesPresent = false;
			reasons.push('required file missing from candidate workspace: ' + file.path);
			continue;
		}
		if (file.sha256 && String(entry.sha256 || '').toLowerCase() !== String(file.sha256).toLowerCase()) {
			checks.requiredFilesPresent = false;
			reasons.push('required file hash mismatch: ' + file.path);
		}
		if (typeof file.minBytes === 'number' && Number(entry.sizeBytes || 0) < file.minBytes) {
			checks.requiredFilesPresent = false;
			reasons.push('required file is too small (empty/incomplete): ' + file.path);
		}
		if (typeof file.containsText === 'string' && file.containsText.length > 0) {
			containsTextCriteriaChecked += 1;
			if (!input.workspaceRoot) {
				containsTextCriteriaFailed += 1;
				checks.requiredFilesPresent = false;
				reasons.push('required file content cannot be verified without workspaceRoot: ' + file.path);
				continue;
			}
			try {
				const root = path.resolve(input.workspaceRoot);
				const abs = path.resolve(root, file.path);
				if (!abs.startsWith(root + path.sep) && abs !== root) throw new Error('path traversal');
				const text = fs.readFileSync(abs, 'utf8');
				if (!text.includes(file.containsText)) {
					containsTextCriteriaFailed += 1;
					checks.requiredFilesPresent = false;
					reasons.push('required file content does not contain the protected expected value: ' + file.path);
				}
			} catch (err) {
				containsTextCriteriaFailed += 1;
				checks.requiredFilesPresent = false;
				reasons.push('required file content unreadable: ' + file.path);
			}
		}
	}
	checks.requiredFileContainsText =
		containsTextCriteriaChecked > 0 && containsTextCriteriaFailed === 0;

	const changedFiles = Array.isArray(input.changedFiles) ? input.changedFiles : [];
	const unauthorized = changedFiles
		.map((value) => String(value).replace(/\s+\(deleted\)$/, ''))
		.filter((value) => !pathAllowed(value, criteria.authorizedPaths || []));
	checks.changedFilesAuthorized = unauthorized.length === 0;
	if (!checks.changedFilesAuthorized) {
		reasons.push('candidate changed unauthorized paths: ' + unauthorized.join(', '));
	}
	const forbidden = Array.isArray(criteria.forbiddenPaths) ? criteria.forbiddenPaths : [];
	const forbiddenTouched = changedFiles
		.map((value) => String(value).replace(/\s+\(deleted\)$/, ''))
		.filter((value) => forbidden.some((f) => normalizePath(value).startsWith(normalizePath(f).replace(/\/\*\*$/, ''))));
	checks.forbiddenPathsUntouched = forbiddenTouched.length === 0;
	if (!checks.forbiddenPathsUntouched) reasons.push('candidate touched forbidden paths: ' + forbiddenTouched.join(', '));

	const isolation = (result && result.isolation) || {};
	checks.nonRootUser = isolation.uid === 1000;
	checks.readonlyRoot = isolation.rootWritable === false;
	checks.networkDisabled = isolation.networkReachable === false;
	checks.dockerSocketInaccessible = isolation.dockerSocketAccessible === false;
	checks.noNewPrivileges = isolation.noNewPrivs === '1';
	checks.seccompEnabled = isolation.seccomp === '2';
	checks.capabilitiesDropped = /^0+$/.test(String(isolation.capEff || ''));
	checks.oracleAbsentFromCandidatePhase =
		isolation.oracleReadable === false &&
		isolation.protectedReadable === false &&
		isolation.verifierCriteriaReadable === false;
	checks.otherArmMemoryAbsent = isolation.otherArmMemoryReadable === false;
	checks.generalMemoryAbsent = isolation.generalMemoryReadable === false;
	checks.realEngramAbsent = isolation.realEngramStoreReadable === false;
	checks.descendantsTerminated = isolation.allOtherProcessesTerminated === true;
	checks.candidatePhaseResultSealed = Boolean(result && result.sealedByRunner === true);
	for (const [name, ok] of Object.entries({
		nonRootUser: checks.nonRootUser,
		readonlyRoot: checks.readonlyRoot,
		networkDisabled: checks.networkDisabled,
		dockerSocketInaccessible: checks.dockerSocketInaccessible,
		noNewPrivileges: checks.noNewPrivileges,
		seccompEnabled: checks.seccompEnabled,
		capabilitiesDropped: checks.capabilitiesDropped,
		oracleAbsentFromCandidatePhase: checks.oracleAbsentFromCandidatePhase,
		otherArmMemoryAbsent: checks.otherArmMemoryAbsent,
		generalMemoryAbsent: checks.generalMemoryAbsent,
		realEngramAbsent: checks.realEngramAbsent,
		descendantsTerminated: checks.descendantsTerminated,
		candidatePhaseResultSealed: checks.candidatePhaseResultSealed,
	})) {
		if (!ok) reasons.push('candidate phase isolation check failed: ' + name);
	}

	checks.expectedRunnerArtifact = !criteria.candidateExecutorSha256 ||
		String(result && result.runnerSha256 || '').toLowerCase() === String(criteria.candidateExecutorSha256).toLowerCase();
	if (!checks.expectedRunnerArtifact) reasons.push('candidate executor artifact hash mismatch');

	if (criteria.observerAcceptance) {
		const observer = evaluateObserverDriver(result, criteria.observerAcceptance);
		checks.observerAcceptance = observer.passed;
		Object.assign(checks, observer.checks);
		reasons.push(...observer.reasons);
	}

	checks.evaluatorExecutedCandidateCode = false;
	checks.candidateStdoutUsedForVerdict = false;
	checks.verdictSource = 'protected_criteria_and_hash_manifest';

	const verdict = {
		schemaVersion: 1,
		passed: reasons.length === 0,
		reasons,
		checks,
		evaluatorArtifactSha256: sha256(fs.readFileSync(__filename)),
		evaluatedAt: new Date().toISOString(),
		executedCandidateCode: false,
		candidateStdoutUsedForVerdict: false,
	};
	fs.writeFileSync(OUTPUT_PATH, JSON.stringify(verdict, null, 2));
	console.log('PODA_PROTECTED_EVALUATION_DONE');
	process.exitCode = verdict.passed ? 0 : 1;
}

if (require.main === module) {
	try {
		main();
	} catch (err) {
		const verdict = {
			schemaVersion: 1,
			passed: false,
			reasons: ['protected evaluator error: ' + String(err && err.message ? err.message : err)],
			checks: {},
			executedCandidateCode: false,
			candidateStdoutUsedForVerdict: false,
		};
		try {
			fs.writeFileSync(OUTPUT_PATH, JSON.stringify(verdict, null, 2));
		} catch (_) { /* ignore */ }
		process.exitCode = 1;
	}
}

module.exports = { evaluateObserverDriver, OBSERVER_REQUIRED_SECTIONS };
