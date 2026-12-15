'use strict';
/**
 * PODA — untrusted candidate observer harness (child process only).
 *
 * Loads the candidate module inside a dedicated child process and returns raw
 * outputs over a structured stdout protocol. It never decides a verdict; the
 * parent driver and protected evaluator do. If the candidate exits early,
 * changes process.exitCode or prints extra text, the parent ignores the exit
 * code and accepts only one structured message matching its run nonce.
 */
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
	const observation = () => {
		try {
			return typeof globalThis.__PODA_OBSERVER_GET_OBSERVATION__ === 'function'
				? globalThis.__PODA_OBSERVER_GET_OBSERVATION__()
				: { networkCalls: null, childProcessCalls: null, fsWriteCalls: null, events: ['observation hook missing'] };
		} catch (_) {
			return { networkCalls: null, childProcessCalls: null, fsWriteCalls: null, events: ['observation hook failed'] };
		}
	};
	try {
		const input = JSON.parse(raw || '{}');
		const candidatePath = process.argv[2] || '/workspace/dist/src/poda/observer/index.js';
		const candidate = require(candidatePath);
		const required = ['buildObserverView', 'applyJournalEvent', 'renderObserverTerminal', 'renderObserverHtml'];
		for (const name of required) {
			if (!candidate || typeof candidate[name] !== 'function') {
				throw new Error('missing export: ' + name);
			}
		}
		const view = candidate.buildObserverView(input.input);
		const updated = candidate.applyJournalEvent(view, input.incrementalEvent);
		const terminal = String(candidate.renderObserverTerminal(view));
		const html = String(candidate.renderObserverHtml(view));
		console.log('PODA_OBSERVER_CANDIDATE_RESULT:' + JSON.stringify({
			ok: true,
			nonce: input.harnessNonce,
			view,
			updated,
			terminal,
			html,
			observation: observation(),
		}));
	} catch (err) {
		console.log('PODA_OBSERVER_CANDIDATE_RESULT:' + JSON.stringify({
			ok: false,
			error: String(err && err.message ? err.message : err),
			observation: observation(),
		}));
	}
});
