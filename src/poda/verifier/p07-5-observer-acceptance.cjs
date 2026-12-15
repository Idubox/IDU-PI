'use strict';
/**
 * PODA P07.5 — protected acceptance for the first self-development observer.
 *
 * Runs inside the candidate phase (no oracle). It imports the candidate's
 * compiled observer module and exercises it with randomized synthetic inputs.
 * It rejects empty/missing modules, incomplete surfaces and hardcoded/fictitious
 * output. The evaluator phase still makes the final verdict from these results.
 */
const path = require('path');
const crypto = require('crypto');

const REQUIRED_SECTIONS = [
	'quotas',
	'tokens',
	'cache',
	'memory',
	'cerebelo',
	'pellizco',
];

function randomTag() {
	return 'tag-' + crypto.randomBytes(5).toString('hex');
}

function known(value) {
	return { known: true, value };
}

function unknown() {
	return { known: false, value: null };
}

function makeInput(tag) {
	const executorId = 'exec-' + tag;
	const sessionId = 'session-' + tag;
	const responseText = 'public response ' + tag;
	const toolName = 'tool-' + tag;
	return {
		missionId: 'mission-' + tag,
		status: 'running',
		events: [
			{
				schemaVersion: 1,
				at: new Date().toISOString(),
				missionId: 'mission-' + tag,
				type: 'turn_started',
				data: { turn: 1, promptBytes: 10 },
			},
			{
				schemaVersion: 1,
				at: new Date().toISOString(),
				missionId: 'mission-' + tag,
				type: 'executor_response',
				data: {
					turn: 1,
					ok: true,
					summary: responseText,
					changedFiles: [],
					nativeSessionId: sessionId,
				},
			},
			{
				schemaVersion: 1,
				at: new Date().toISOString(),
				missionId: 'mission-' + tag,
				type: 'tool_event',
				data: { turn: 1, toolName, path: 'file-' + tag, isError: false },
			},
		],
		costs: {
			accumulatedApiEquivalentUsd: known(1.23),
			realSpendUsd: unknown(),
			quotaRemainingPct: unknown(),
			quotaResetAt: unknown(),
		},
		agents: [
			{
				executorId,
				sessionId,
				status: 'running',
				publicResponses: [responseText],
				tools: [{ toolName, path: 'file-' + tag, isError: false }],
			},
		],
	};
}

function evaluateObserverModule(candidate, tag) {
	const reasons = [];
	const checks = {};
	const input = makeInput(tag);
	checks.module_present = candidate && typeof candidate === 'object';
	if (!checks.module_present) {
		return { passed: false, reasons: ['observer module missing'], checks };
	}
	const fnNames = ['buildObserverView', 'applyJournalEvent', 'renderObserverTerminal', 'renderObserverHtml'];
	for (const name of fnNames) {
		checks['export_' + name] = typeof candidate[name] === 'function';
		if (!checks['export_' + name]) reasons.push('missing export: ' + name);
	}
	if (reasons.length > 0) return { passed: false, reasons, checks };

	let view;
	try {
		view = candidate.buildObserverView(input);
	} catch (err) {
		return { passed: false, reasons: ['buildObserverView threw: ' + String(err && err.message || err)], checks };
	}
	checks.view_object = Boolean(view && typeof view === 'object');
	if (!checks.view_object) return { passed: false, reasons: ['buildObserverView did not return an object'], checks };
	checks.mission_id = view.missionId === input.missionId;
	checks.status = view.status === input.status;
	checks.read_only = view.inferenceConsumedByObserver === false;
	checks.top_bar = Boolean(view.topBar);
	checks.executor_count = view.topBar && view.topBar.executorCount === 1;
	checks.session_count = view.topBar && view.topBar.sessionCount === 1;
	checks.cost_separation =
		Boolean(view.topBar && view.topBar.costs) &&
		view.topBar.costs.accumulatedApiEquivalentUsd &&
		view.topBar.costs.accumulatedApiEquivalentUsd.known === true &&
		view.topBar.costs.realSpendUsd &&
		view.topBar.costs.realSpendUsd.known === false;
	checks.random_agent_present =
		Array.isArray(view.agents) &&
		view.agents.some((agent) => agent.executorId === input.agents[0].executorId);
	checks.random_response_present = JSON.stringify(view).includes(input.agents[0].publicResponses[0]);
	checks.random_tool_present = JSON.stringify(view).includes(input.agents[0].tools[0].toolName);
	checks.side_cards =
		Array.isArray(view.sideCards) &&
		REQUIRED_SECTIONS.every((id) => view.sideCards.some((card) => card.id === id));
	checks.conversation_events =
		Array.isArray(view.conversation) &&
		view.conversation.some((entry) => String(entry.text || '').includes(input.agents[0].publicResponses[0]));

	for (const [name, ok] of Object.entries(checks)) {
		if (!ok) reasons.push('view check failed: ' + name);
	}

	let terminal = '';
	let html = '';
	try {
		terminal = String(candidate.renderObserverTerminal(view));
		html = String(candidate.renderObserverHtml(view));
	} catch (err) {
		reasons.push('render threw: ' + String(err && err.message || err));
	}
	checks.terminal_random_executor = terminal.includes(input.agents[0].executorId);
	checks.terminal_random_response = terminal.includes(input.agents[0].publicResponses[0]);
	checks.terminal_random_tool = terminal.includes(input.agents[0].tools[0].toolName);
	checks.terminal_sections = REQUIRED_SECTIONS.every((section) => {
		const re = new RegExp(section, 'i');
		return re.test(terminal);
	});
	checks.terminal_unknown = /unknown/i.test(terminal);
	checks.terminal_cost_labels =
		/api.?equivalent/i.test(terminal) && /real spend/i.test(terminal) && /quota/i.test(terminal);
	checks.html_sections = REQUIRED_SECTIONS.every((section) =>
		new RegExp('data-card=["\\\']' + section + '["\\\']', 'i').test(html));
	checks.html_random_executor = html.includes(input.agents[0].executorId);
	checks.html_random_response = html.includes(input.agents[0].publicResponses[0]);
	const terminalChecks = {
		terminal_random_executor: checks.terminal_random_executor,
		terminal_random_response: checks.terminal_random_response,
		terminal_random_tool: checks.terminal_random_tool,
		terminal_sections: checks.terminal_sections,
		terminal_unknown: checks.terminal_unknown,
		terminal_cost_labels: checks.terminal_cost_labels,
		html_sections: checks.html_sections,
		html_random_executor: checks.html_random_executor,
		html_random_response: checks.html_random_response,
	};
	for (const [name, ok] of Object.entries(terminalChecks)) {
		if (!ok) reasons.push('render check failed: ' + name);
	}

	const toolTag = 'incremental-' + tag;
	let updated;
	try {
		updated = candidate.applyJournalEvent(view, {
			schemaVersion: 1,
			at: new Date().toISOString(),
			missionId: input.missionId,
			type: 'tool_event',
			data: { turn: 2, toolName: toolTag, path: 'next.txt', isError: false },
		});
	} catch (err) {
		reasons.push('applyJournalEvent threw: ' + String(err && err.message || err));
	}
	checks.incremental_update = JSON.stringify(updated || {}).includes(toolTag);
	if (!checks.incremental_update) reasons.push('incremental journal update did not reach the view');

	return { passed: reasons.length === 0, reasons: [...new Set(reasons)], checks };
}

function main() {
	const candidatePath = path.join('/workspace', 'dist', 'src', 'poda', 'observer', 'index.js');
	let candidate = null;
	try {
		candidate = require(candidatePath);
	} catch (err) {
		const verdict = {
			schemaVersion: 1,
			passed: false,
			reasons: ['observer implementation missing or not compiled: ' + String(err && err.message || err)],
			checks: {},
		};
		console.log('PODA_OBSERVER_ACCEPTANCE:' + JSON.stringify(verdict));
		process.exitCode = 1;
		return;
	}
	const verdict = evaluateObserverModule(candidate, randomTag());
	console.log('PODA_OBSERVER_ACCEPTANCE:' + JSON.stringify(verdict));
	process.exitCode = verdict.passed ? 0 : 1;
}

if (require.main === module) main();

module.exports = { evaluateObserverModule, REQUIRED_SECTIONS, randomTag };
