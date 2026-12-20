'use strict';
/**
 * PODA — untrusted observer candidate worker process.
 *
 * Trusted acceptance driver spawns this file in a SEPARATE child process with
 * Node's permission model (no fs writes, no child processes, no workers/addons)
 * and the verifier container's external controls (--network none, read-only
 * rootfs, no credentials, no oracle). Candidate code is loaded only here; it
 * never shares the driver, runner or protected evaluator execution space.
 *
 * The driver treats everything this process emits as untrusted data. The
 * per-invocation token arrives on stdin, is consumed before candidate code is
 * required, and never leaves this closure; the driver ignores all output that
 * does not carry that exact token.
 */
const fs = require('fs');

const captured = {
	stringify: JSON.stringify,
	parse: JSON.parse,
	writeStdout: process.stdout.write.bind(process.stdout),
	exit: process.exit.bind(process),
};
const getObservation =
	typeof globalThis.__PODA_OBSERVER_GET_OBSERVATION__ === 'function'
		? globalThis.__PODA_OBSERVER_GET_OBSERVATION__
		: () => ({ networkCalls: null, childProcessCalls: null, fsWriteCalls: null, events: ['observation hook missing'] });

function observationSnapshot() {
	try {
		return getObservation();
	} catch (_) {
		return { networkCalls: null, childProcessCalls: null, fsWriteCalls: null, events: ['observation hook failed'] };
	}
}

function emit(token, payload) {
	captured.writeStdout('PODA_OBSERVER_WORKER_RESULT:' + token + ':' + captured.stringify(payload) + '\n');
}

async function loadCandidate(candidatePath) {
	try {
		return require(candidatePath);
	} catch (err) {
		const code = err && err.code ? err.code : '';
		const message = String((err && err.message) || err);
		if (code === 'ERR_REQUIRE_ESM' || /require\(\) of ES Module|ES Module/i.test(message)) {
			const { pathToFileURL } = require('url');
			const imported = await import(pathToFileURL(candidatePath).href);
			const merged = { ...(imported && imported.default && typeof imported.default === 'object' ? imported.default : {}), ...imported };
			return merged;
		}
		throw err;
	}
}

async function main() {
	let token = '';
	let payload = null;
	try {
		// The observation hook took the input from a file and removed it (see p07-5-observer-observation.cjs); a pipe,
		// where one is given instead, is consumed once.
		const take = globalThis.__PODA_OBSERVER_TAKE_INPUT__;
		const taken = typeof take === 'function' ? take() : null;
		const raw = taken !== null ? taken : fs.readFileSync(0, 'utf8');
		payload = captured.parse(raw || '{}');
		token = typeof payload.token === 'string' ? payload.token : '';
	} catch (err) {
		emit('', { ok: false, error: 'worker input malformed: ' + String((err && err.message) || err) });
		captured.exit(0);
		return;
	}
	if (!token) {
		emit('', { ok: false, error: 'worker input missing token' });
		captured.exit(0);
		return;
	}
	const input = payload.input;
	const incrementalEvents = Array.isArray(payload.incrementalEvents) ? payload.incrementalEvents : [];
	const candidatePath = process.argv[2] || '/workspace/dist/src/poda/observer/index.js';
	const inputSnapshotBefore = captured.stringify(input);
	let result;
	try {
		const candidate = await loadCandidate(candidatePath);
		const required = ['buildObserverView', 'applyJournalEvent', 'renderObserverTerminal', 'renderObserverHtml'];
		for (const name of required) {
			if (!candidate || typeof candidate[name] !== 'function') {
				throw new Error('missing export: ' + name);
			}
		}
		const view = candidate.buildObserverView(input);
		const viewSnapshotBefore = captured.stringify(view);
		let current = view;
		const incrementalViews = [];
		for (const event of incrementalEvents) {
			current = candidate.applyJournalEvent(current, event);
			incrementalViews.push(current);
		}
		const viewSnapshotAfter = captured.stringify(view);
		const updated = current;
		const initialTerminal = String(candidate.renderObserverTerminal(view));
		const initialHtml = String(candidate.renderObserverHtml(view));
		const updatedTerminal = String(candidate.renderObserverTerminal(updated));
		const updatedHtml = String(candidate.renderObserverHtml(updated));
		const inputSnapshotAfter = captured.stringify(input);
		result = {
			ok: true,
			view,
			incrementalViews,
			updated,
			terminal: initialTerminal,
			html: initialHtml,
			updatedTerminal,
			updatedHtml,
			protocol: {
				inputUnchanged: inputSnapshotBefore === inputSnapshotAfter,
				viewNotMutated: viewSnapshotBefore === viewSnapshotAfter,
			},
			observation: observationSnapshot(),
		};
	} catch (err) {
		result = {
			ok: false,
			error: String((err && err.message) || err),
			observation: observationSnapshot(),
		};
	}
	emit(token, result);
	captured.exit(0);
}

main().catch((err) => {
	try {
		emit('', { ok: false, error: String((err && err.message) || err) });
	} catch (_) { /* ignore */ }
	captured.exit(0);
});
