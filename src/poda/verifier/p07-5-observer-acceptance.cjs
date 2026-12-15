'use strict';
/**
 * PODA — trusted observer acceptance driver (candidate phase).
 *
 * Generates randomized inputs, spawns the candidate harness in a separate
 * child process, ignores the child exit code, and emits one structured result
 * over stdout for the protected evaluator. The candidate module is never
 * loaded in the driver or evaluator process.
 */
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

function randomTag() {
	return 'tag-' + crypto.randomBytes(6).toString('hex');
}

function argValue(name, fallback) {
	const index = process.argv.indexOf(name);
	return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function makeInput(tag) {
	const executorId = 'exec-' + tag;
	const sessionId = 'session-' + tag;
	const responseText = 'public response ' + tag;
	const toolName = 'tool-' + tag;
	return {
		harnessNonce: crypto.randomBytes(12).toString('hex'),
		input: {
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
				accumulatedApiEquivalentUsd: { known: true, value: 1.23 },
				realSpendUsd: { known: false, value: null },
				quotaRemainingPct: { known: false, value: null },
				quotaResetAt: { known: false, value: null },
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
		},
		incrementalEvent: {
			schemaVersion: 1,
			at: new Date().toISOString(),
			missionId: 'mission-' + tag,
			type: 'tool_event',
			data: { turn: 2, toolName: 'incremental-' + tag, path: 'next.txt', isError: false },
		},
	};
}

function runChild(tag, candidatePath) {
	return new Promise((resolve) => {
		const input = makeInput(tag);
		const harness = path.join(__dirname, 'p07-5-observer-candidate-harness.cjs');
		const observation = path.join(__dirname, 'p07-5-observer-observation.cjs');
		const childEnv = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (/API_KEY|SECRET|TOKEN|CREDENTIAL|AUTH/i.test(key)) continue;
			if (value !== undefined) childEnv[key] = value;
		}
		const child = spawn(process.execPath, ['-r', observation, harness, candidatePath], {
			stdio: ['pipe', 'pipe', 'pipe'],
			env: childEnv,
			windowsHide: true,
		});
		let stdout = '';
		let stderr = '';
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk) => { stdout += chunk; });
		child.stderr.on('data', (chunk) => { stderr += chunk; });
		let settled = false;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
			resolve(result);
		};
		const timer = setTimeout(() => {
			finish({ candidateResult: null, childStatus: 'timeout', stderrBytes: stderr.length });
		}, 15000);
		child.on('error', (err) => {
			finish({ candidateResult: null, childStatus: 'spawn_error', error: String(err && err.message || err) });
		});
		child.on('close', () => {
			const line = stdout
				.split(/\r?\n/)
				.map((value) => value.trim())
				.filter((value) => value.startsWith('PODA_OBSERVER_CANDIDATE_RESULT:'))
				.at(-1);
			if (!line) {
				finish({ candidateResult: null, childStatus: 'no_structured_result', stderrBytes: stderr.length });
				return;
			}
			let parsed = null;
			try {
				parsed = JSON.parse(line.slice('PODA_OBSERVER_CANDIDATE_RESULT:'.length));
			} catch (_) {
				parsed = null;
			}
			if (!parsed || parsed.nonce !== input.harnessNonce) {
				finish({ candidateResult: null, childStatus: 'nonce_or_schema_mismatch' });
				return;
			}
			finish({ candidateResult: parsed, childStatus: 'structured_result' });
		});
		child.stdin.end(JSON.stringify(input));
	});
}

async function main() {
	const tag = argValue('--tag', null) || randomTag();
	const candidatePath = argValue('--candidate', '/workspace/dist/src/poda/observer/index.js');
	const child = await runChild(tag, candidatePath);
	const driverResult = {
		schemaVersion: 1,
		tag,
		childStatus: child.childStatus,
		childExitCodeIgnored: true,
		candidateResult: child.candidateResult,
	};
	console.log('PODA_OBSERVER_DRIVER_RESULT:' + JSON.stringify(driverResult));
	// Driver exit code never decides the verdict; evaluator reads the structured result.
	process.exitCode = 0;
}

if (require.main === module) {
	main().catch((err) => {
		console.log('PODA_OBSERVER_DRIVER_RESULT:' + JSON.stringify({
			schemaVersion: 1,
			tag: argValue('--tag', null),
			childStatus: 'driver_error',
			candidateResult: null,
			error: String(err && err.message ? err.message : err),
		}));
		process.exitCode = 0;
	});
}

module.exports = { makeInput, randomTag };
